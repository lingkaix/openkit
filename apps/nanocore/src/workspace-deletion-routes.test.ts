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
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import {
  ApiCallError,
  parseWorkspaceSharingError,
} from '../../../packages/core-client/src/index.js';
import { asApiError } from './api-errors.js';
import { restoreWorkspaceDeletionMutationAdmission } from './app.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import type { AuthVariables } from './auth/middleware.js';
import { requireAdministratorOperation } from './auth/operation-authorizer.js';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import { runBootPhases } from './bootstrap/phases.js';
import { createBootId } from './bootstrap/readiness.js';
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
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './storage/db.js';
import { retrieveWorkspaceKnowledge } from './storage/index-rebuild.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { WORKSPACE_BACKUP_POLICY } from './storage/workspace-backup.js';
import {
  readWorkspaceSnapshotMetadata,
  withVerifiedWorkspaceSnapshotSource,
} from './storage/workspace-backup-bundle.js';
import {
  readRecoveryExecution,
  resumeWorkspaceRecoveryOwner,
} from './storage/workspace-recovery-journal.js';
import { finishWorkspaceRecoveryAtCore } from './storage/workspace-restore.js';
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
import { recoveryJournalFact } from './test-support/recovery-journal.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import {
  admittedWorkerStoragePurgeDecisions,
  createWorkerEnvironmentOperations,
} from './worker-environments/worker-environment-operations.js';
import { WORKSPACE_DELETION_LEGAL_HOLD_OWNERS } from './workspace-deletion-evidence.js';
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
      // Current API Projection owns the personal deletion code and absence of details.
      const error = await response.json();
      expect(error.code).toBe('personal_workspace_not_deletable');
      expect(error).not.toHaveProperty('details');
      expect(
        parseWorkspaceSharingError(new ApiCallError(response.status, error.message, error))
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

it.each(
  [
    {
      kind: 'filesystem',
      fail: (root: string, marker: string) => readFileSync(join(root, marker)),
      diagnostic: {
        errorClass: 'SystemError',
        errorCode: 'ENOENT',
        message: 'no such file or directory',
      },
    },
    {
      kind: 'control writer',
      fail: (_root: string, marker: string) => {
        throw Object.assign(new ControlStoreWorkerError('no-space', 'not-committed'), {
          message: marker,
        });
      },
      diagnostic: {
        errorClass: 'ControlStoreWorkerError',
        errorCode: 'no-space',
        message: 'Control database writer failed.',
      },
    },
    {
      kind: 'opaque',
      fail: (_root: string, marker: string) => {
        throw Object.assign(new TypeError(marker.repeat(1024)), { name: marker });
      },
      diagnostic: { errorClass: 'TypeError', message: 'Exception message withheld.' },
    },
  ].flatMap((fault) =>
    ['phase write', 'request listing'].map((boundary) => ({ ...fault, boundary }))
  )
)(
  'logs a safe $kind deletion cause from $boundary without changing the public failure',
  async ({ fail, diagnostic, boundary }) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-deletion-cause-'));
    const coreDb = openCoreDb(dataRoot);
    const originalWrite = writeWorkspaceDeletionRequest;
    const originalList = deletionRequestOwner.listWorkspaceDeletionRequests;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    const requestList = vi.spyOn(deletionRequestOwner, 'listWorkspaceDeletionRequests');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      applyMigrations(coreDb);
      await openAdmittedTestNanoHost(coreDb);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace('Deletion cause fixture');
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
      const app = createApp({
        coreDb,
        dataRoot,
        mode: 'local',
        store,
        turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      });
      const requestId = randomUUID();
      const privateMarker = 'opaque-fixture-marker';
      if (boundary === 'request listing') {
        requestList.mockImplementation((root, workspaceId) => {
          if (root === dataRoot && workspaceId === workspace.id) fail(root, privateMarker);
          return originalList(root, workspaceId);
        });
      } else {
        phaseWrite.mockImplementation((root, record) => {
          if (record.requestId === requestId && record.phase === 'fenced')
            fail(root, privateMarker);
          return originalWrite(root, record);
        });
      }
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
          }
        )
      );
      expect(response.status).toBe(409);
      const body = await response.text();
      expect(body).toBe(
        await asApiError(
          'Workspace deletion state requires operator recovery.',
          'recovery_required',
          409
        ).text()
      );
      expect(body).not.toContain(privateMarker);
      const messages = log.mock.calls.filter(
        ([event]) => event === 'workspace.delete.recovery_required'
      );
      expect(messages).toEqual([
        [
          'workspace.delete.recovery_required',
          {
            workspaceId: workspace.id,
            requestId,
            ...diagnostic,
          },
        ],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(privateMarker);
    } finally {
      log.mockRestore();
      requestList.mockRestore();
      phaseWrite.mockRestore();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
);

it.each(['before request creation', 'after Core begin'] as const)(
  'releases a deletion freeze after an unreadable final request listing %s',
  async (boundary) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-deletion-freeze-read-fault-'));
    const coreDb = openCoreDb(dataRoot);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalWrite = writeWorkspaceDeletionRequest;
    const originalList = deletionRequestOwner.listWorkspaceDeletionRequests;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    const requestList = vi.spyOn(deletionRequestOwner, 'listWorkspaceDeletionRequests');
    try {
      applyMigrations(coreDb);
      await openAdmittedTestNanoHost(coreDb);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace('Deletion freeze read fault');
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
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
      const client = getControlStoreWorkerClient();
      const tryFreeze = client.tryFreezeWorkspace.bind(client);
      const freezeProbe = vi.spyOn(client, 'tryFreezeWorkspace');
      let acquired = false;
      let releases = 0;
      freezeProbe.mockImplementation((root, workspaceId, inspect) => {
        const result = tryFreeze(root, workspaceId, inspect);
        if (workspaceId === workspace.id && result.status === 'frozen') {
          acquired = true;
          const release = result.release;
          vi.spyOn(result, 'release').mockImplementation(() => {
            releases++;
            release();
          });
        }
        return result;
      });
      const requestId = randomUUID();
      const remove = (id = requestId) =>
        app.request(
          ...operationRequest(
            'workspace.delete',
            { workspaceId: workspace.id },
            {
              body: JSON.stringify({
                confirmation: `permanently-delete-workspace:${workspace.id}:1`,
                expectedRegistryRevision: 1,
                requestId: id,
              }),
            }
          )
        );
      let unreadable = false;
      phaseWrite.mockImplementation((root, record) => {
        const result = originalWrite(root, record);
        if (record.requestId === requestId && record.phase === 'exported') {
          unreadable = true;
          throw new ControlStoreWorkerError('no-space', 'unknown');
        }
        return result;
      });
      requestList.mockImplementation((root, workspaceId) => {
        if (
          root === dataRoot &&
          workspaceId === workspace.id &&
          (unreadable || (boundary === 'before request creation' && acquired))
        ) {
          throw new TypeError('Injected retained request listing failure.');
        }
        return originalList(root, workspaceId);
      });
      try {
        const failure = await remove();
        expect(failure.status).toBe(409);
        expect(await failure.text()).toBe(
          await asApiError(
            'Workspace deletion state requires operator recovery.',
            'recovery_required',
            409
          ).text()
        );
      } finally {
        phaseWrite.mockRestore();
        requestList.mockRestore();
        freezeProbe.mockRestore();
      }
      const retained = originalList(dataRoot, workspace.id);
      expect(retained.map(({ phase }) => phase)).toEqual(
        boundary === 'after Core begin' ? ['exported'] : []
      );
      expect(client.isWorkspaceMutationClosed(dataRoot, workspace.id, 'capture')).toBe(true);
      expect((await remove(randomUUID())).status).toBe(409);
      expect(originalList(dataRoot, workspace.id)).toEqual(retained);
      const retried = await remove();
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
      expect(releases).toBe(1);
      if (boundary === 'after Core begin') {
        const events = log.mock.calls.filter(
          ([event]) => event === 'workspace.delete.recovery_required'
        );
        expect(events).toEqual([
          [
            'workspace.delete.recovery_required',
            {
              workspaceId: workspace.id,
              requestId,
              errorClass: 'ControlStoreWorkerError',
              errorCode: 'no-space',
              message: 'Control database writer failed.',
            },
          ],
          [
            'workspace.delete.recovery_required',
            {
              workspaceId: workspace.id,
              requestId,
              errorClass: 'TypeError',
              message: 'Exception message withheld.',
            },
          ],
        ]);
      }
    } finally {
      log.mockRestore();
      phaseWrite.mockRestore();
      requestList.mockRestore();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
);

it('reopens only the exact orphaned capture fence when a blocked deletion is retried', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-blocked-deletion-freeze-'));
  const coreDb = openCoreDb(dataRoot);
  const originalList = deletionRequestOwner.listWorkspaceDeletionRequests;
  const originalWrite = deletionRequestOwner.writeWorkspaceDeletionRequest;
  const requestList = vi.spyOn(deletionRequestOwner, 'listWorkspaceDeletionRequests');
  const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Blocked deletion freeze');
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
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
    const client = getControlStoreWorkerClient();
    const requestId = randomUUID();
    const origin = { deletionRequestId: requestId, revision: 1 };
    const remove = (id = requestId) =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            body: JSON.stringify({
              confirmation: `permanently-delete-workspace:${workspace.id}:1`,
              expectedRegistryRevision: 1,
              requestId: id,
            }),
          }
        )
      );
    const originalRead = client.readAdmittedNanoHost.bind(client);
    let blockedWritten = false;
    const ledgerRead = vi
      .spyOn(client, 'readAdmittedNanoHost')
      .mockImplementation((root, query) => {
        if (
          root === dataRoot &&
          originalList(root, workspace.id).some((r) => r.requestId === requestId)
        )
          throw new Error('Injected Worker storage ledger read failure after request creation.');
        return originalRead(root, query);
      });
    phaseWrite.mockImplementation((root, record) => {
      const written = originalWrite(root, record);
      if (record.requestId === requestId && record.phase === 'blocked') {
        blockedWritten = true;
        throw new Error('Injected failure after the real blocked request write.');
      }
      return written;
    });
    requestList.mockImplementation((root, workspaceId) => {
      if (root === dataRoot && workspaceId === workspace.id && blockedWritten)
        throw new Error('Injected final deletion request listing failure.');
      return originalList(root, workspaceId);
    });
    try {
      const failed = await remove();
      expect(failed.status).toBe(409);
      expect(await failed.text()).toBe(
        await asApiError(
          'Workspace deletion state requires operator recovery.',
          'recovery_required',
          409
        ).text()
      );
    } finally {
      ledgerRead.mockRestore();
      requestList.mockRestore();
      phaseWrite.mockRestore();
    }
    expect(blockedWritten).toBe(true);
    const blocked = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
    expect(blocked.phase).toBe('blocked');
    expect(
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id=?')
        .get(workspace.id)
    ).toEqual({ status: 'active', revision: 1 });
    expect(client.isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(true);
    expect(client.isWorkspaceCaptureActive(dataRoot, workspace.id)).toBe(false);
    const expectBlockedRetry = async () => {
      const retried = await remove();
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ deletion: { phase: 'blocked' } });
      expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual(blocked);
    };
    await expectBlockedRetry();
    const releaseMutation = client.enterWorkspaceMutation(dataRoot, workspace.id);
    expect(releaseMutation).not.toBeNull();
    releaseMutation?.();

    client.restoreWorkspaceRecoveryClosed(dataRoot, workspace.id, origin);
    const live = client.tryResumeWorkspaceRecovery(dataRoot, workspace.id, origin, () => []);
    if (live.status !== 'frozen') throw new Error('Expected a live same-origin freeze.');
    try {
      await expectBlockedRetry();
      expect(client.ownsWorkspaceFreeze(dataRoot, workspace.id, live)).toBe(true);
    } finally {
      live.release();
    }
    for (const other of [
      { ...origin, revision: 2 },
      { ...origin, deletionRequestId: randomUUID() },
    ]) {
      client.restoreWorkspaceRecoveryClosed(dataRoot, workspace.id, other);
      await expectBlockedRetry();
      const protectedFreeze = client.tryResumeWorkspaceRecovery(
        dataRoot,
        workspace.id,
        other,
        () => []
      );
      if (protectedFreeze.status !== 'frozen')
        throw new Error('Expected the other origin to remain fenced.');
      protectedFreeze.release();
    }
    client.restoreWorkspaceRecoveryClosed(dataRoot, workspace.id, origin);
    await expectBlockedRetry();
    const fresh = await remove(randomUUID());
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
  } finally {
    requestList.mockRestore();
    phaseWrite.mockRestore();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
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
  }
);

it('refuses running work before admission and preserves exact deletion retry after cleanup failure', async () => {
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
    await store.createAgentSession({
      agentId: 'agent_codex_host',
      createdAt: timestamp,
      id: testEntityId('as', 'session_workspace_deletion_blocker'),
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
    const requestPath = join(requestRoot, 'request.json');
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

    await store.updateAgentSession(testEntityId('as', 'session_workspace_deletion_blocker'), {
      status: 'closed',
      updatedAt: new Date().toISOString(),
    });
    closeWorkspaceMcpSessions.mockRejectedValueOnce(new Error('injected MCP cleanup failure'));
    const cleanupFailure = await remove();
    expect(cleanupFailure.status).toBe(409);
    expect(await cleanupFailure.json()).toMatchObject({ code: 'recovery_required' });
    expect(closeWorkspaceMcpSessions).toHaveBeenCalledExactlyOnceWith(workspace.id);
    expect(existsSync(sourceRoot)).toBe(true);
    expect(lstatSync(sourceRoot).ino).toBe(sourceInode);
    expect(store.getThread(workspace.id, thread.id)).toEqual(thread);
    expect(
      coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual(beforeRegistry);
    expect(coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all()).toEqual(
      beforeReceipts
    );
    expect(coreDb.sqlite.prepare('SELECT * FROM audit_events').all()).toEqual(beforeAudits);

    const requestRootStat = lstatSync(requestRoot);
    const requestStat = lstatSync(requestPath);
    const requestRecord = JSON.parse(readFileSync(requestPath, 'utf8')) as Record<string, unknown>;
    const retainedRequest = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
    expect(requestRootStat.isDirectory()).toBe(true);
    expect(requestRootStat.mode & 0o777).toBe(0o700);
    expect(requestStat.isFile()).toBe(true);
    expect(requestStat.mode & 0o777).toBe(0o600);
    expect(requestRecord).toMatchObject({
      confirmation,
      expectedRegistryRevision: 1,
      originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
      phase: 'requested',
      requestId,
      schemaVersion: 1,
      workspaceId: workspace.id,
      recoveryBackupId: expect.any(String),
    });
    expect(
      existsSync(
        join(
          dataRoot,
          'server',
          'backups',
          'workspaces',
          workspace.id,
          requestRecord.recoveryBackupId as string,
          'seal.json'
        )
      )
    ).toBe(false);
    expect(JSON.stringify(requestRecord)).not.toContain(dataRoot);
    const changedInput = await remove({
      confirmation: `permanently-delete-workspace:${workspace.id}:2`,
      expectedRegistryRevision: 2,
      requestId,
    });
    expect(changedInput.status).toBe(409);
    expect(await changedInput.json()).toMatchObject({ code: 'idempotency_key_conflict' });
    const competingRequest = await remove({
      ...input,
      requestId: '00000000-0000-4000-8000-000000000015',
    });
    expect(competingRequest.status).toBe(409);
    expect(await competingRequest.json()).toMatchObject({ code: 'workspace_deletion_in_progress' });
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual(
      retainedRequest
    );
    expect(closeWorkspaceMcpSessions).toHaveBeenCalledTimes(1);

    const retry = await remove();
    expect(retry.status, await retry.clone().text()).toBe(200);
    const result = await retry.json();
    expect(result).toMatchObject({
      deletion: { phase: 'cleaned', status: 'deleted', workspaceId: workspace.id },
    });
    expect(closeWorkspaceMcpSessions).toHaveBeenCalledTimes(2);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toMatchObject({
      originalOwnerUserId: requestRecord.originalOwnerUserId,
      recoveryBackupId: requestRecord.recoveryBackupId,
      phase: 'cleaned',
    });
    expect(
      coreDb.sqlite
        .prepare(
          'SELECT owner_user_id, status, revision FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(workspace.id)
    ).toEqual({ owner_user_id: requestRecord.originalOwnerUserId, status: 'deleted', revision: 3 });
    expect(
      coreDb.sqlite
        .prepare('SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?')
        .get(requestId)
    ).toEqual({ count: 1 });
    expect(
      coreDb.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'"
        )
        .get(workspace.id, requestId)
    ).toEqual({ count: 1 });
    const replay = await remove();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(closeWorkspaceMcpSessions).toHaveBeenCalledTimes(2);
    expect(
      coreDb.sqlite
        .prepare('SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?')
        .get(requestId)
    ).toEqual({ count: 1 });
    expect(
      coreDb.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'"
        )
        .get(workspace.id, requestId)
    ).toEqual({ count: 1 });
  } finally {
    await workerMcpGateway.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

async function assertRefusesDeletionWhileNonterminal(
  blocker:
    | 'scheduler recovery evidence'
    | 'physical worker cleanup'
    | 'approved apply plan'
    | 'idle ready native binding',
  requestId: string
) {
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
}

it.each([
  ['scheduler recovery evidence', '00000000-0000-4000-8000-000000000027'],
  ['physical worker cleanup', '00000000-0000-4000-8000-000000000028'],
  ['approved apply plan', '00000000-0000-4000-8000-000000000029'],
] as const)('refuses deletion while %s remains nonterminal', assertRefusesDeletionWhileNonterminal);

// CARRIED(t-release-min)
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
  'refuses deletion while idle ready native binding remains nonterminal',
  () =>
    assertRefusesDeletionWhileNonterminal(
      'idle ready native binding',
      '00000000-0000-4000-8000-000000000037'
    )
);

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

it.each(['live reconciliation', 'cold boot'] as const)(
  'blocks deletion with a final-cut digest when user disable wins before Core begin at %s',
  async (boundary) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-delete-before-begin-disable-'));
    let coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      await openAdmittedTestNanoHost(coreDb);
      const ownerUserId = ensureLocalUser(coreDb);
      const adminId = testEntityId('usr', 'before-begin-disable-admin');
      const now = Date.now();
      coreDb.sqlite
        .prepare(`INSERT INTO users (
        id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
      ) VALUES (?, 'Admin', 'before-begin-admin@example.test', false, ?, ?, 'human', 'active', NULL)`)
        .run(adminId, now, now);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
      });
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace('Disable before deletion begin');
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
      const buildApp = (currentStore: FsStore) =>
        createApp({
          coreDb,
          dataRoot,
          mode: 'server',
          store: currentStore,
          turnExecutor: new SimulatedTurnExecutor({ coreDb }),
          releaseIdentity: {
            releaseTag: null,
            sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          },
        });
      let app = buildApp(store);
      const client = getControlStoreWorkerClient();
      const requestId = randomUUID();
      const headers = { authorization: `Bearer ${admin.secret}` };
      const remove = () =>
        app.request(
          ...operationRequest(
            'workspace.delete',
            { workspaceId: workspace.id },
            {
              headers,
              body: JSON.stringify({
                requestId,
                expectedRegistryRevision: 1,
                confirmation: `permanently-delete-workspace:${workspace.id}:1`,
              }),
            }
          )
        );
      const disable = () =>
        app.request(
          ...operationRequest(
            'user.disable',
            { targetUserId: ownerUserId },
            {
              headers,
              body: JSON.stringify({ requestId: randomUUID() }),
            }
          )
        );
      const registry = () =>
        coreDb.sqlite
          .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id=?')
          .get(workspace.id);
      const readRequest = () => readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
      const deleteRegistry = client.workspaceDeletion.bind(client);
      let observedCut: ReturnType<typeof readRequest> | undefined;
      let disableStatus: number | undefined;
      const beginBoundary = vi
        .spyOn(client, 'workspaceDeletion')
        .mockImplementation(async (...args) => {
          if (args[1].stage === 'begin' && args[1].workspaceId === workspace.id) {
            expect(registry()).toEqual({ status: 'active', revision: 1 });
            const cut = readRequest();
            expect(cut.phase).toBe('fenced');
            expect(cut.recoveryBackupManifestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
            observedCut = cut;
            if (boundary === 'cold boot') {
              // Interrupt only live reconciliation, after the public command commits user disable.
              const close = vi
                .spyOn(client, 'closeWorkspaceMutations')
                .mockRejectedValueOnce(
                  new Error('Injected stop before live deletion reconciliation.')
                );
              try {
                await disable();
                expect(close).toHaveBeenCalledWith(dataRoot, workspace.id);
              } finally {
                close.mockRestore();
              }
            } else {
              disableStatus = (await disable()).status;
            }
          }
          return deleteRegistry(...args);
        });
      try {
        const stopped = await remove();
        expect(stopped.status).toBe(409);
      } finally {
        beginBoundary.mockRestore();
      }
      expect(observedCut).toBeDefined();
      expect(coreDb.sqlite.prepare('SELECT status FROM users WHERE id=?').get(ownerUserId)).toEqual(
        { status: 'disabled' }
      );
      expect(registry()).toEqual({ status: 'active', revision: 1 });
      if (boundary === 'live reconciliation') {
        expect(disableStatus).toBe(200);
      } else {
        expect(readRequest()).toEqual(observedCut);
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        coreDb = openCoreDb(dataRoot);
        const boot = await runBootPhases({
          bootId: createBootId(),
          phases: [
            {
              name: 'scheduler-restart-recovery',
              subsystem: 'scheduler',
              critical: true,
              run: () => {
                restoreWorkspaceDeletionMutationAdmission({ coreDb, dataRoot });
                return { status: 'ok' };
              },
            },
          ],
        });
        expect(boot.outcomes[0]?.outcome).toEqual({ status: 'ok' });
        expect(boot.readiness).toMatchObject({ overall: 'ready', acceptingProductWork: true });
        app = buildApp(new FsStore({ dataRoot }));
      }
      const blocked = readRequest();
      expect(blocked).toEqual({
        ...observedCut,
        phase: 'blocked',
        recoveryBackupManifestDigest: null,
      });
      const gate = getControlStoreWorkerClient();
      expect(gate.isWorkspaceMutationClosed(dataRoot, workspace.id, 'capture')).toBe(false);
      const release = gate.enterWorkspaceMutation(dataRoot, workspace.id);
      expect(release).not.toBeNull();
      release?.();
      const retry = await remove();
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ deletion: { phase: 'blocked' } });
      expect(readRequest()).toEqual(blocked);
    } finally {
      await shutdownControlStoreWorkerClient();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
);

it('keeps capture writes fenced when user disable closes a fresh deletion after Core begin', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-delete-begin-disable-owner-'));
  const coreDb = openCoreDb(dataRoot);
  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const adminId = testEntityId('usr', 'post-begin-disable-admin');
    const now = Date.now();
    coreDb.sqlite
      .prepare(`INSERT INTO users (
      id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
    ) VALUES (?, 'Admin', 'post-begin-admin@example.test', false, ?, ?, 'human', 'active', NULL)`)
      .run(adminId, now, now);
    const admin = createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: adminId,
      scope: 'server-admin',
      workspaceIds: [],
    });
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Delete while disabling owner');
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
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
    const requestId = randomUUID();
    const client = getControlStoreWorkerClient();
    const deleteRegistry = client.workspaceDeletion.bind(client);
    const registry = () =>
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id=?')
        .get(workspace.id);
    let disableStatus: number | undefined;
    const beginBoundary = vi
      .spyOn(client, 'workspaceDeletion')
      .mockImplementation(async (...args) => {
        const result = await deleteRegistry(...args);
        if (args[1].stage === 'begin' && args[1].workspaceId === workspace.id) {
          // Execute the real competing command before delivering the committed begin to deletion.
          expect(registry()).toEqual({ status: 'deleting', revision: 2 });
          expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId).phase).toBe(
            'fenced'
          );
          expect(client.isWorkspaceCaptureActive(dataRoot, workspace.id)).toBe(true);
          const disabled = await app.request(
            ...operationRequest(
              'user.disable',
              { targetUserId: ownerUserId },
              {
                headers: { authorization: `Bearer ${admin.secret}` },
                body: JSON.stringify({ requestId: randomUUID() }),
              }
            )
          );
          disableStatus = disabled.status;
          expect(client.isWorkspaceMutationClosed(dataRoot, workspace.id, 'capture')).toBe(true);
        }
        return result;
      });
    try {
      const response = await app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            headers: { authorization: `Bearer ${admin.secret}` },
            body: JSON.stringify({
              requestId,
              expectedRegistryRevision: 1,
              confirmation: `permanently-delete-workspace:${workspace.id}:1`,
            }),
          }
        )
      );
      expect(disableStatus).toBe(200);
      expect(response.status).toBe(409);
      expect(await response.text()).toBe(
        await asApiError(
          'Workspace deletion state requires operator recovery.',
          'recovery_required',
          409
        ).text()
      );
    } finally {
      beginBoundary.mockRestore();
    }
    expect(registry()).toEqual({ status: 'deleting', revision: 2 });
    expect(client.isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(true);
    const admitWrite = client.enterWorkspaceMutation(dataRoot, workspace.id, 'capture');
    admitWrite?.();
    expect(admitWrite).toBeNull();
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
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

it('preserves private Thread ownership only through the exact current deletion recovery backup', async () => {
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
    const requestId = '00000000-0000-4000-8000-000000000974';
    const deleted = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            requestId,
            expectedRegistryRevision: 1,
            confirmation: `permanently-delete-workspace:${workspace.id}:1`,
          }),
        }
      )
    );
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(await deleted.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
    const request = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
    const backup = await readWorkspaceSnapshotMetadata({
      ...WORKSPACE_BACKUP_POLICY,
      dataRoot,
      workspaceId: workspace.id,
      backupId: request.recoveryBackupId!,
    });
    const wrongRecoveryId = randomUUID();
    const recoveryLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const wrongRequest = await app.request(
        ...operationRequest(
          'workspace.deleted-recover',
          { workspaceId: workspace.id },
          {
            body: JSON.stringify({
              deletionRequestId: '00000000-0000-4000-8000-000000000975',
              requestId: wrongRecoveryId,
            }),
          }
        )
      );
      expect(wrongRequest.status).toBe(409);
      expect(await wrongRequest.text()).toBe(
        await asApiError(
          'Deleted Workspace recovery requires operator inspection.',
          'recovery_required',
          409
        ).text()
      );
      expect(recoveryLog).toHaveBeenCalledWith('workspace.deleted-recover.recovery_required', {
        workspaceId: workspace.id,
        requestId: wrongRecoveryId,
        errorClass: 'SystemError',
        errorCode: 'ENOENT',
        message: 'no such file or directory',
      });
    } finally {
      recoveryLog.mockRestore();
    }
    expect(existsSync(join(dataRoot, 'workspaces', workspace.id))).toBe(false);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual(request);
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
    const recoveryRequestId = randomUUID();
    const recover = () =>
      app.request(
        ...operationRequest(
          'workspace.deleted-recover',
          { workspaceId: workspace.id },
          { body: JSON.stringify({ deletionRequestId: requestId, requestId: recoveryRequestId }) }
        )
      );
    const recovered = await recover();
    expect(recovered.status, await recovered.clone().text()).toBe(200);
    const result = await recovered.json();
    expect(result).toMatchObject({
      command: 'restore',
      disposition: 'restored',
      workspaceId: workspace.id,
    });
    expect(JSON.stringify(result)).not.toContain(privateThread.id);
    expect(store.getThread(workspace.id, privateThread.id)).toEqual(
      expect.objectContaining({ id: privateThread.id, visibility: 'private', privateOwnerUserId })
    );
    const replay = await recover();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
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
    const deleted = await response.json();
    expect(deleted).toMatchObject({
      deletion: { phase: 'cleaned', status: 'deleted', workspaceId: workspace.id },
    });
    const deletion = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
    expect(deletion).toMatchObject({
      phase: 'cleaned',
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
    expect(existsSync(join(dataRoot, 'workspaces', workspace.id))).toBe(false);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual(deletion);
    const exportedTrace = await withVerifiedWorkspaceSnapshotSource(
      {
        ...WORKSPACE_BACKUP_POLICY,
        dataRoot,
        source: {
          kind: 'local-snapshot',
          workspaceId: workspace.id,
          backupId: deletion.recoveryBackupId!,
        },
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
  const workspaceBackupParent = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-backup-'));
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
    const workspaceBackupRoot = join(workspaceBackupParent, 'workspace');
    cpSync(canonicalWorkspaceRoot, workspaceBackupRoot, { recursive: true });

    const requestId = '00000000-0000-4000-8000-000000000011';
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
    const completedRequest = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
    expect(completedRequest.recoveryBackupId).toBe(deleted.deletion.recoveryBackupId);
    expect(completedRequest.closureId).toBe(`wsclose_delete_${requestId}`);
    const workspaceExportsRoot = join(dataRoot, 'server', 'exports', 'workspaces', workspace.id);
    expect(existsSync(join(workspaceExportsRoot, priorExport.exportId))).toBe(false);
    const workspaceBackupsRoot = join(dataRoot, 'server', 'backups', 'workspaces', workspace.id);
    expect(readdirSync(workspaceBackupsRoot).filter((entry) => entry !== 'objects')).toEqual([
      completedRequest.recoveryBackupId,
    ]);
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT owner_user_id, status, revision
           FROM workspace_registry WHERE workspace_id = ?`
        )
        .get(workspace.id)
    ).toEqual({
      owner_user_id: 'usr_00000000-0000-7000-8000-000000000001',
      revision: 3,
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

    const deletionRequestPath = join(
      dataRoot,
      'server',
      'exports',
      'workspace-deletions',
      workspace.id,
      requestId,
      'request.json'
    );
    const cleanupSentinel = join(dataRoot, 'server', 'deletion-cleanup-sentinel');
    writeFileSync(cleanupSentinel, 'must survive');
    writeFileSync(
      deletionRequestPath,
      `${JSON.stringify({
        ...completedRequest,
        cleanedAt: null,
        phase: 'deleted',
        stagingRelativePath: 'server',
      })}\n`
    );
    const unsafeCleanupReplay = await app.request(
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
    expect(unsafeCleanupReplay.status).toBe(409);
    expect(existsSync(cleanupSentinel)).toBe(true);
    writeFileSync(deletionRequestPath, `${JSON.stringify(completedRequest)}\n`);
    writeWorkspaceDeletionRequest(dataRoot, {
      ...completedRequest,
      cleanedAt: null,
      phase: 'deleted',
    });

    const deletionReplay = await app.request(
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
    expect(deletionReplay.status, await deletionReplay.clone().text()).toBe(200);
    expect(await deletionReplay.json()).toMatchObject({
      deletion: { phase: 'cleaned', status: 'deleted', workspaceId: workspace.id },
    });

    const stagingRoot = join(dataRoot, completedRequest.stagingRelativePath!);
    cpSync(workspaceBackupRoot, stagingRoot, { recursive: true });
    cpSync(workspaceBackupRoot, canonicalWorkspaceRoot, { recursive: true });
    writeWorkspaceDeletionRequest(dataRoot, {
      ...completedRequest,
      cleanedAt: null,
      phase: 'deleted',
    });
    const contradictoryCleanup = await app.request(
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
    expect(contradictoryCleanup.status).toBe(409);
    expect(existsSync(stagingRoot)).toBe(true);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId).phase).toBe('deleted');

    rmSync(stagingRoot, { recursive: true });
    writeWorkspaceDeletionRequest(dataRoot, completedRequest);
    const contradictoryReplay = await app.request(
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
    expect(contradictoryReplay.status).toBe(409);
    const activeWorkspaceIds = listActiveWorkspaceIdsForActor(
      coreDb,
      'usr_00000000-0000-7000-8000-000000000001'
    );
    const contradictoryRecovery = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            deletionRequestId: requestId,
            requestId: '00000000-0000-4000-8000-000000000031',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(contradictoryRecovery.status).toBe(409);
    expect(
      listActiveWorkspaceIdsForActor(coreDb, 'usr_00000000-0000-7000-8000-000000000001')
    ).toEqual(activeWorkspaceIds);
    rmSync(canonicalWorkspaceRoot, { recursive: true });

    const reboundRequest = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
    writeWorkspaceDeletionRequest(dataRoot, {
      ...reboundRequest,
      originalOwnerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c',
    });
    const unboundRecovery = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            deletionRequestId: requestId,
            requestId: '00000000-0000-4000-8000-000000000017',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(unboundRecovery.status).toBe(409);
    writeWorkspaceDeletionRequest(dataRoot, reboundRequest);

    const closureRoot = join(
      dataRoot,
      'server',
      'exports',
      'workspace-closures',
      workspace.id,
      reboundRequest.closureId!
    );
    const activeBeforeManifestTamper = listActiveWorkspaceIdsForActor(
      coreDb,
      'usr_00000000-0000-7000-8000-000000000001'
    );
    const exportManifestPath = join(
      workspaceBackupsRoot,
      reboundRequest.recoveryBackupId!,
      'manifest.json'
    );
    const exportManifestText = readFileSync(exportManifestPath, 'utf8');
    const exportManifest = JSON.parse(exportManifestText) as Record<string, unknown>;
    writeFileSync(
      exportManifestPath,
      `${JSON.stringify({ ...exportManifest, sourceDeploymentId: 'tampered' }, null, 2)}\n`
    );
    const tamperedExportRecovery = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            deletionRequestId: requestId,
            requestId: '00000000-0000-4000-8000-000000000032',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(tamperedExportRecovery.status).toBe(409);
    writeFileSync(exportManifestPath, exportManifestText);

    const closureManifestPath = join(closureRoot, 'workspace-closure.json');
    const closureManifestText = readFileSync(closureManifestPath, 'utf8');
    const closureManifest = JSON.parse(closureManifestText) as Record<string, unknown>;
    writeFileSync(
      closureManifestPath,
      `${JSON.stringify({ ...closureManifest, sourceDeploymentId: 'tampered' }, null, 2)}\n`
    );
    const tamperedClosureRecovery = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            deletionRequestId: requestId,
            requestId: '00000000-0000-4000-8000-000000000033',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(tamperedClosureRecovery.status).toBe(409);
    expect(
      listActiveWorkspaceIdsForActor(coreDb, 'usr_00000000-0000-7000-8000-000000000001')
    ).toEqual(activeBeforeManifestTamper);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual(reboundRequest);
    writeFileSync(closureManifestPath, closureManifestText);

    const unexpectedClosureFile = join(closureRoot, 'unexpected.txt');
    writeFileSync(unexpectedClosureFile, 'not inventoried');
    const extendedClosureRecovery = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            deletionRequestId: requestId,
            requestId: '00000000-0000-4000-8000-000000000018',
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(extendedClosureRecovery.status).toBe(409);
    rmSync(unexpectedClosureFile);

    const recoveryRequestId = '00000000-0000-4000-8000-000000000012';
    const recoveryResponse = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({ deletionRequestId: requestId, requestId: recoveryRequestId }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );
    expect(recoveryResponse.status, await recoveryResponse.clone().text()).toBe(200);
    const recovered = await recoveryResponse.json();
    expect(recovered).toMatchObject({
      command: 'restore',
      disposition: 'restored',
      workspaceId: workspace.id,
      selection: { kind: 'admission', requestId: recoveryRequestId },
      restrictedRecovery: false,
      nextAction: 'none',
    });
    expect(
      coreDb.sqlite
        .prepare('SELECT owner_user_id, status FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual({ owner_user_id: 'usr_00000000-0000-7000-8000-000000000001', status: 'active' });
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT user_id, status FROM workspace_members
           WHERE workspace_id = ? ORDER BY user_id`
        )
        .all(workspace.id)
    ).toEqual([
      { status: 'active', user_id: 'usr_00000000-0000-7000-8000-000000000001' },
      { status: 'removed', user_id: 'usr_00000000-0000-7d56-82f8-ec994b63859b' },
    ]);
    expect(store.getThread(workspace.id, privateThread.id)?.privateOwnerUserId).toBe(
      privateThread.privateOwnerUserId
    );
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
    rmSync(workspaceBackupParent, { force: true, recursive: true });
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
  const input = {
    confirmation: `permanently-delete-workspace:${workspace.id}:1`,
    expectedRegistryRevision: 1,
    requestId,
  };
  const invoke = () =>
    app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        }
      )
    );
  return { dataRoot, coreDb, workspace, requestId, invoke, app, store, actorId };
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

it('rolls deleted target reactivation, Audit and result back together on late admission failure, then finishes with query-only Main', async () => {
  const f = await nativeDeletionRouteFixture();
  let releaseRecovery: (() => void) | undefined;
  try {
    const sibling = await f.store.createWorkspace('Healthy beside deleted recovery');
    recordWorkspaceOwnerMembership({
      coreDb: f.coreDb,
      workspaceId: sibling.id,
      ownerUserId: f.actorId,
    });
    const deleted = await f.invoke();
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const deletion = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
    const recoveryRequestId = randomUUID();
    const recover = () =>
      f.app.request(
        ...operationRequest(
          'workspace.deleted-recover',
          { workspaceId: f.workspace.id },
          {
            body: JSON.stringify({ deletionRequestId: f.requestId, requestId: recoveryRequestId }),
          }
        )
      );
    const tuple = () => ({
      registry: f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry ORDER BY workspace_id')
        .all(),
      members: f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_members ORDER BY workspace_id,user_id')
        .all(),
      admission: recoveryJournalFact(f.coreDb.sqlite, recoveryRequestId, f.dataRoot),
      audit: f.coreDb.sqlite
        .prepare(
          "SELECT * FROM audit_events WHERE action='workspace.deleted-recover' AND request_id=? ORDER BY rowid"
        )
        .all(recoveryRequestId),
    });
    const before = tuple();
    const siblingBytes = stagedDeletionBytes(join(f.dataRoot, 'workspaces', sibling.id));
    // The final admission state change follows registry reactivation, its Audit
    // and the updated original report. They must all roll back with this fault.
    f.coreDb.sqlite.exec(`CREATE TRIGGER deletion_recovery_terminal_failure
      BEFORE UPDATE OF phase ON control_executions
      WHEN NEW.definition_version='core-workspace-recovery/v1' AND OLD.phase='open' AND NEW.phase='closed' AND NEW.terminal_cause IS NULL
      BEGIN SELECT RAISE(ABORT, 'DELETION_RECOVERY_TERMINAL_FAULT'); END`);
    const refused = await recover();
    expect(refused.status, await refused.clone().text()).toBe(200);
    const pending = await refused.json();
    expect(pending).toEqual({
      command: 'restore',
      disposition: 'pending',
      workspaceId: f.workspace.id,
      selection: { kind: 'admission', requestId: recoveryRequestId },
      droppedSourceMemberIds: [],
      restrictedRecovery: false,
      nextAction: 'finish',
    });
    const prepared = tuple();
    expect(prepared.registry).toEqual(before.registry);
    expect(prepared.members).toEqual(before.members);
    expect(prepared.audit).toEqual([]);
    expect(prepared.admission).toMatchObject({
      admission_id: recoveryRequestId,
      workspace_id: f.workspace.id,
      backup_id: deletion.recoveryBackupId,
      state: 'prepared',
      revision: 1,
    });
    const proof = JSON.parse((prepared.admission as { proof_json: string }).proof_json);
    expect(proof.result.disposition).toBe('quarantined');
    expect(proof.capture.manifestDigest).toBe(deletion.recoveryBackupManifestDigest);
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(true);
    expect(existsSync((prepared.admission as { candidate_ref: string }).candidate_ref)).toBe(false);
    const placedBytes = stagedDeletionBytes(join(f.dataRoot, 'workspaces', f.workspace.id));
    const owned = readRecoveryExecution(f.coreDb, recoveryRequestId)!;
    // The original public admission already fenced this empty fixture's runtime.
    // Rejoin its exact owner for the SQL tuple; physical digest/integrity checks
    // still run in the real selected producer, without another public census.
    const freeze = resumeWorkspaceRecoveryOwner(f.coreDb, owned, () => []);
    if (freeze.status !== 'frozen')
      throw new Error('Expected exact deleted target recovery owner.');
    releaseRecovery = freeze.release;
    const actor = { kind: 'local' as const, userId: f.actorId };
    const owner = {
      core: f.coreDb,
      actor,
      native: { freeze },
      currentAuthority: () => {
        requireAdministratorOperation(f.coreDb, actor, 'api.call');
        expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(
          deletion
        );
      },
      deletedRecovery: { deletion, actorId: f.actorId },
    };
    const finish = () =>
      finishWorkspaceRecoveryAtCore(owner, {
        dataRoot: f.dataRoot,
        workspaceId: f.workspace.id,
        selection: { kind: 'admission' as const, requestId: recoveryRequestId },
      });
    await expect(finish()).rejects.toBeInstanceOf(Error);
    expect(tuple()).toEqual(prepared);
    expect(stagedDeletionBytes(join(f.dataRoot, 'workspaces', f.workspace.id))).toEqual(
      placedBytes
    );
    expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(deletion);
    expect(stagedDeletionBytes(join(f.dataRoot, 'workspaces', sibling.id))).toEqual(siblingBytes);
    f.coreDb.sqlite.exec('DROP TRIGGER deletion_recovery_terminal_failure');
    f.coreDb.sqlite.pragma('query_only = ON');
    expect(() =>
      f.coreDb.sqlite
        .prepare(
          `UPDATE control_executions SET revision=revision WHERE id IN (SELECT execution_id FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.requestId')=?)`
        )
        .run(recoveryRequestId)
    ).toThrow(/readonly/i);
    const selectedResult = await finish();
    expect(selectedResult).toMatchObject({
      command: 'finish',
      disposition: 'restored',
      workspaceId: f.workspace.id,
      selection: { kind: 'admission', requestId: recoveryRequestId },
    });
    freeze.release();
    // Public terminal readmission still validates the real Store/config and
    // returns the original deleted-recovery report before ordinary serving.
    const recovered = await recover();
    expect(recovered.status, await recovered.clone().text()).toBe(200);
    const result = await recovered.json();
    expect(result).toMatchObject({
      disposition: 'restored',
      workspaceId: f.workspace.id,
      currentRevision: deletion.expectedRegistryRevision + 3,
      selection: { kind: 'admission', requestId: recoveryRequestId },
    });
    const committed = tuple();
    expect(committed.registry).toContainEqual(
      expect.objectContaining({
        workspace_id: f.workspace.id,
        owner_user_id: deletion.originalOwnerUserId,
        status: 'active',
        revision: deletion.expectedRegistryRevision + 3,
      })
    );
    expect(committed.members).toEqual(prepared.members);
    expect(committed.admission).toMatchObject({ state: 'finished', revision: 2 });
    const retained = JSON.parse((committed.admission as { proof_json: string }).proof_json);
    expect(retained.result).toMatchObject({
      disposition: 'restored',
      currentRevision: deletion.expectedRegistryRevision + 3,
      selection: { kind: 'admission', requestId: recoveryRequestId },
    });
    expect(committed.audit).toEqual([
      expect.objectContaining({
        action: 'workspace.deleted-recover',
        actor_json: JSON.stringify({ kind: 'user', id: f.actorId }),
        request_id: recoveryRequestId,
        workspace_id: f.workspace.id,
        outcome: 'succeeded',
      }),
    ]);
    const replay = await recover();
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(tuple()).toEqual(committed);
    expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(deletion);
    expect(stagedDeletionBytes(join(f.dataRoot, 'workspaces', sibling.id))).toEqual(siblingBytes);
  } finally {
    releaseRecovery?.();
    f.coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 120_000);

it('runs the complete deletion API with Main Core query-only and replays the exact durable terminal truth after native shutdown', async () => {
  const f = await nativeDeletionRouteFixture();
  try {
    f.coreDb.sqlite.pragma('query_only = ON');
    expect(f.coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
    expect(() =>
      f.coreDb.sqlite
        .prepare('UPDATE workspace_registry SET revision = revision WHERE workspace_id = ?')
        .run(f.workspace.id)
    ).toThrowError(expect.objectContaining({ code: 'SQLITE_READONLY' }));
    const response = await f.invoke();
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    const request = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
    expect(request).toMatchObject({
      phase: 'cleaned',
      retainedStaging: false,
      terminalAuditEventId: expect.any(String),
      commandReceiptKey: expect.any(String),
      recoveryBackupId: expect.any(String),
      recoveryBackupManifestDigest: expect.any(String),
      closureId: expect.any(String),
      closureDigest: expect.any(String),
    });
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(false);
    expect(existsSync(join(f.dataRoot, request.stagingRelativePath!))).toBe(false);
    const terminal = () => ({
      registry: f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .get(f.workspace.id),
      audit: f.coreDb.sqlite
        .prepare(
          "SELECT * FROM audit_events WHERE workspace_id = ? AND action = 'workspace.delete'"
        )
        .all(f.workspace.id),
      receipt: f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_key = ?')
        .get(request.commandReceiptKey),
    });
    const committed = terminal();
    expect(committed.registry).toMatchObject({ status: 'deleted', revision: 3 });
    expect(committed.audit).toHaveLength(1);
    expect(committed.audit[0]).toMatchObject({
      audit_event_id: request.terminalAuditEventId,
      request_id: f.requestId,
    });
    expect(committed.receipt).toMatchObject({
      command_name: 'workspace.delete',
      request_id: f.requestId,
      response_kind: 'workspace_deletion',
      response_id: f.requestId,
    });
    await shutdownControlStoreWorkerClient();
    // The replay must reconcile retained truth and must not submit another native mutation.
    const replay = await f.invoke();
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect(terminal()).toEqual(committed);
    expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(request);
  } finally {
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 30_000);

it('retains exact staged bytes and file request after a late native receipt failure and completes only on the explicit same-request retry', async () => {
  const f = await nativeDeletionRouteFixture();
  try {
    // Valid owner setup precedes this physical SQL fault. No authority or receipt is fabricated.
    f.coreDb.sqlite.exec(`CREATE TRIGGER deletion_route_receipt_failure
      BEFORE INSERT ON idempotency_requests WHEN NEW.command_name = 'workspace.delete'
      BEGIN SELECT RAISE(ABORT, 'injected route terminal receipt failure'); END`);
    f.coreDb.sqlite.pragma('query_only = ON');
    const failed = await f.invoke();
    expect(failed.status).toBe(409);
    const staged = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
    expect(staged).toMatchObject({
      phase: 'staged',
      terminalAuditEventId: null,
      commandReceiptKey: null,
      recoveryBackupManifestDigest: expect.any(String),
      closureDigest: expect.any(String),
    });
    const stagingRoot = join(f.dataRoot, staged.stagingRelativePath!);
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(false);
    expect(existsSync(stagingRoot)).toBe(true);
    const requestPath = join(
      f.dataRoot,
      'server',
      'exports',
      'workspace-deletions',
      f.workspace.id,
      f.requestId,
      'request.json'
    );
    const requestBytes = readFileSync(requestPath);
    const bytes = stagedDeletionBytes(stagingRoot);
    expect(bytes.length).toBeGreaterThan(0);
    const sql = () => ({
      registry: f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .get(f.workspace.id),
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
    expect(rolledBack.registry).toMatchObject({ status: 'deleting', revision: 2 });
    expect(rolledBack.audit).toEqual([]);
    expect(rolledBack.receipt).toEqual([]);
    const retryFailure = await f.invoke();
    expect(retryFailure.status).toBe(409);
    expect(sql()).toEqual(rolledBack);
    expect(readFileSync(requestPath)).toEqual(requestBytes);
    expect(stagedDeletionBytes(stagingRoot)).toEqual(bytes);
    // Remove only the injected failure through a separate physical fixture handle.
    const repair = openCoreDb(f.dataRoot);
    try {
      repair.sqlite.exec('DROP TRIGGER deletion_route_receipt_failure');
    } finally {
      repair.sqlite.close();
    }
    const retry = await f.invoke();
    expect(retry.status, await retry.clone().text()).toBe(200);
    const completed = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
    expect(completed).toMatchObject({
      ...staged,
      phase: 'cleaned',
      retainedStaging: false,
      cleanedAt: expect.any(String),
      terminalAuditEventId: expect.any(String),
      commandReceiptKey: expect.any(String),
    });
    expect(existsSync(stagingRoot)).toBe(false);
    expect(sql().registry).toMatchObject({ status: 'deleted', revision: 3 });
    expect(sql().audit).toHaveLength(1);
    expect(sql().receipt).toHaveLength(1);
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

// CARRIED(t-release-min)
it
  .skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')
  .each([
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
    const response = await f.invoke();
    expect(response.status, await response.clone().text()).toBe(409);
    const error = await response.json();
    expect(error).toMatchObject({ code: 'recovery_required' });
    expect(error.message).toMatch(/inspect.*cleanup.*retry/i);
    expect(error.message).toContain('administration.cleanup-read');
    expect(error.message).toContain('worker-environment.purge');
    expect(error.message).toMatch(/purge.*only.*active.*contributor/i);
    expect(error.message).toMatch(/cleanup.*unavailable.*after-v0.1.0/i);
    expect(JSON.stringify(error)).not.toContain(binding.storageRef);
    expect(JSON.stringify(error)).not.toContain('private-thread');
    expect(
      f.coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
        .get(f.workspace.id)
    ).toEqual({ status: 'active', revision: 1 });
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(true);
    expect(
      getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspace.id)
    ).toBe(false);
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

// CARRIED(t-release-min)
it
  .skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')
  .each(['retained', 'unreadable', 'already-removed-staging'])(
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
    const f = await nativeDeletionRouteFixture(admitted);
    try {
      const response = await f.invoke();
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
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

// CARRIED(t-release-min)
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
  'admits deletion with proved purged Worker storage without disclosing hidden contributors',
  async () => {
    const f = await nativeDeletionRouteFixture();
    const { db, binding } = deletionStorageFixture(f);
    try {
      db.sqlite
        .prepare("UPDATE worker_storage_bindings SET state = 'purged', purged_at = ?")
        .run(binding.createdAt);
      const response = await f.invoke();
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
    } finally {
      db.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

// CARRIED(t-release-min)
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
  'replays historical cleaned requests without rewriting them when Worker storage is retained',
  async () => {
    const f = await nativeDeletionRouteFixture();
    let db: ReturnType<typeof deletionStorageFixture>['db'] | undefined;
    try {
      const first = await f.invoke();
      expect(first.status, await first.clone().text()).toBe(200);
      const retained = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
      expect(retained.phase).toBe('cleaned');
      ({ db } = deletionStorageFixture(f));
      const replay = await f.invoke();
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toEqual(await first.json());
      expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(
        retained
      );
    } finally {
      db?.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

// CARRIED(t-release-min)
it
  .skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')
  .each(['fenced', 'closure-sealed', 'staged', 'deleted'] as const)(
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

// CARRIED(t-release-min)
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1').each([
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

// CARRIED(t-release-min)
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1').each([false, true])(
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
      const refused = await f.invoke();
      expect(refused.status).toBe(409);
      expect((await refused.json()).message).toMatch(/purge.*only.*active.*contributor/i);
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
        const retried = await f.invoke();
        expect(retried.status, await retried.clone().text()).toBe(200);
        expect(await retried.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
      } else {
        expect(purge.purgeStorage).not.toHaveBeenCalled();
        expect(getWorkerStorageBinding(db, { storageRef: current.storageRef })?.state).toBe('idle');
        expect(await f.invoke()).toMatchObject({ status: 409 });
      }
    } finally {
      db.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

// CARRIED(t-release-min)
it.skipIf(process.env.OPENKIT_CARRIED_T_RELEASE_MIN !== '1')(
  'resumes exact deleted request after repairing a read fault over owner-proved absence',
  async () => {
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
        if (result.phase === 'deleted')
          throw new Error('Stop after genuine tombstone publication.');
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
      expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(
        retained
      );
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
  }
);
