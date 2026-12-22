// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { prepareDatabases } from './storage/boot-preparation.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './storage/core-write-entry.js';
import { storageIdempotencyKey } from './storage/core-write-operation-table.js';
import { openCoreDb } from './storage/db.js';
import {
  fileWorkerSyncWorkspaceConfigName,
  shutdownFileWorker,
} from './storage/file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from './storage/fs-layout.js';
import type { UserStorageCaller } from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';
import { workspaceStorageOperations } from './storage-operations/workspace.js';
import { createWorkspaceOperations } from './workspace-operations.js';
import { createWorkspaceOffMain } from './workspace-provisioning.js';

const tempRoots: string[] = [];

async function createTestRoot(): Promise<{
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
}> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-update-order-'));
  tempRoots.push(dataRoot);
  ensureLayout(dataRoot);
  await prepareDatabases(dataRoot, { freshInitialization: true });
  return {
    dataRoot,
    seedUser(userId: string, email: string) {
      const coreDb = openCoreDb(dataRoot);
      try {
        const now = Date.now();
        coreDb.sqlite
          .prepare(
            `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
             VALUES (?, ?, ?, 1, 'human', 'active', ?, ?)`
          )
          .run(userId, email, email, now, now);
      } finally {
        coreDb.sqlite.close();
      }
    },
  };
}

function makeAdminCaller(userId: string): UserStorageCaller {
  return {
    kind: 'user',
    userId,
    isDeploymentAdministrator: true,
    sessionId: null,
  };
}

function makeAdminContext(
  userId: string,
  workspaceId: string,
  requestId: string
): AdmittedOperationContext {
  const actor = { kind: 'user' as const, id: userId };
  return {
    kind: 'public',
    delivery: 'human',
    actor: {
      userId,
      kind: 'local',
      isDeploymentAdministrator: true,
      roles: ['deployment_administrator'],
    },
    caller: makeAdminCaller(userId),
    actorRef: actor,
    requestId,
    publicRequestId: requestId,
    authentication: { kind: 'session', credentialId: null },
    scope: { kind: 'authorized-workspace-set', workspaceIds: [workspaceId] },
    signal: undefined,
  } as AdmittedOperationContext;
}

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  await shutdownFileWorker();
  for (const root of tempRoots.splice(0, tempRoots.length)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace.update commit-before-file-projection ordering (review2-primary-509540216 A1)', () => {
  it('never writes workspace.jsonc before SQLite commits, converges cleanly after a crash between SQLite and file sync, and never reverts Later name on replay, expiry, or pruned receipt', async () => {
    const { dataRoot, seedUser } = await createTestRoot();
    const adminId = allocateEntityId('usr');
    seedUser(adminId, 'ws-update-a1@example.com');
    const admin = makeAdminCaller(adminId);

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: admin,
      requestId: randomUUID(),
      name: 'Original Name',
    });
    const wsRoot = workspaceLiveDir(dataRoot, ws.id);
    const configPath = join(wsRoot, 'config', 'workspace.jsonc');
    const originalConfigText = readFileSync(configPath, 'utf8');
    const originalDigest = sha256Hex(originalConfigText);

    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
    const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
    const ops = createWorkspaceOperations({ dataRoot, runtimeConfig, fileAdmission });
    const runUpdate = (input: Parameters<NonNullable<(typeof ops)['workspace.update']>>[0]) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        {
          mode: 'workspace',
          workspaceId: ws.id,
          actor: { kind: 'local', userId: adminId },
        },
        () => ops['workspace.update']!(input, makeAdminContext(adminId, ws.id, input.requestId))
      );
    const readName = async (): Promise<string> => {
      const readTarget = await workspaceTarget(dataRoot, ws.id, { access: 'read' });
      const proj = await getCoreStorageClient(dataRoot).read(
        readTarget,
        workspaceStorageOperations.ops.productProjection,
        {
          dataRoot,
          caller: admin,
          projection: {
            workspaceId: ws.id,
            mode: 'metadata',
            lifecycleState: 'active',
          },
        }
      );
      if (proj.kind !== 'ready') throw new Error('Workspace metadata missing.');
      return proj.metadata.name;
    };

    // 1. Failing recordUpdate before SQLite commit leaves workspace.jsonc completely untouched.
    await expect(
      runUpdate({
        workspaceId: ws.id,
        requestId: randomUUID(),
        name: 'Uncommitted Name',
        kind: 'personal',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);

    // 2. Simulate crash AFTER SQLite commits req1 ("First name") and BEFORE workspace.jsonc sync:
    //    call recordUpdate directly without syncing workspace.jsonc.
    const req1 = randomUUID();
    const target = await workspaceTarget(dataRoot, ws.id, { access: 'write' });
    const firstWrite = await getCoreStorageClient(dataRoot).write(
      target,
      workspaceStorageOperations.ops.recordUpdate,
      {
        caller: admin,
        update: {
          dataRoot,
          workspaceId: ws.id,
          requestId: req1,
          updatedAt: new Date().toISOString(),
          name: 'First name',
        },
      }
    );
    // SQLite committed WITHOUT modifying workspace.jsonc inside the transaction.
    expect(readFileSync(configPath, 'utf8')).toBe(originalConfigText);
    expect(firstWrite.value.pendingConfigSync).toEqual({
      name: 'First name',
      baseConfigDigest: originalDigest,
    });
    // Product projection immediately observes "First name" consistently with SQLite.
    expect(await readName()).toBe('First name');

    // 3. Subsequent rename req2 -> "Later name" succeeds and syncs both workspace.jsonc and runtimeConfig.
    const req2 = randomUUID();
    const laterRes = await runUpdate({ workspaceId: ws.id, requestId: req2, name: 'Later name' });
    expect(laterRes.name).toBe('Later name');
    expect(JSON.parse(readFileSync(configPath, 'utf8')).workspace.name).toBe('Later name');
    expect(
      runtimeConfig.current().workspaceConfigs.find((e) => e.workspaceId === ws.id)?.config
        .workspace.name
    ).toBe('Later name');

    // 4. Replaying req1 within 7 days must NEVER revert workspace.jsonc, runtimeConfig, or projection.
    const replayReq1 = await runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' });
    expect(replayReq1.name).toBe('Later name');
    expect(JSON.parse(readFileSync(configPath, 'utf8')).workspace.name).toBe('Later name');
    expect(
      runtimeConfig.current().workspaceConfigs.find((e) => e.workspaceId === ws.id)?.config
        .workspace.name
    ).toBe('Later name');

    // 5. Day-8 expired receipt on req1 -> refuses 409 recovery_required and keeps "Later name".
    await shutdownAllCoreStorageClients();
    const wsDbPath = workspaceGenerationPath(wsRoot, ws.id, 1);
    const req1Key = storageIdempotencyKey('workspace.update', req1, { workspaceId: ws.id });
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    {
      const wsSqlite = new Database(wsDbPath);
      try {
        wsSqlite
          .prepare('UPDATE idempotency_requests SET expires_at = ? WHERE request_key = ?')
          .run(eightDaysAgo, req1Key);
      } finally {
        wsSqlite.close();
      }
    }
    await expect(
      runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).workspace.name).toBe('Later name');

    // 6. Manually deleting ONLY req1's expired receipt row (review2-primary-509540216 A1 probe)
    //    STILL refuses 409 recovery_required via durable audit_events and keeps "Later name".
    await shutdownAllCoreStorageClients();
    {
      const wsSqlite = new Database(wsDbPath);
      try {
        const deleted = wsSqlite
          .prepare('DELETE FROM idempotency_requests WHERE request_key = ?')
          .run(req1Key);
        expect(deleted.changes).toBe(1);
      } finally {
        wsSqlite.close();
      }
    }
    await expect(
      runUpdate({ workspaceId: ws.id, requestId: req1, name: 'First name' })
    ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).workspace.name).toBe('Later name');
    expect(await readName()).toBe('Later name');

    // 7. Direct authored workspace.jsonc edits take precedence and reject stale CAS syncs.
    const authoredText = `${JSON.stringify({ schemaVersion: 1, workspace: { name: 'Authored Name' } }, null, 2)}\n`;
    writeFileSync(configPath, authoredText, 'utf8');
    const staleSync = await fileWorkerSyncWorkspaceConfigName({
      dataRoot,
      workspaceId: ws.id,
      name: 'Stale Overwrite',
      expectedBaseDigest: originalDigest,
    });
    expect(staleSync).toEqual({ synced: false, reason: 'base-changed' });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).workspace.name).toBe('Authored Name');
    expect(await readName()).toBe('Authored Name');
  });
});
