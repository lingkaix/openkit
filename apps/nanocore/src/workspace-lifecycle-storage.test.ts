import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { controlStoreFor } from './storage/control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './storage/core-write-entry.js';
import { openCoreDb } from './storage/db.js';
import { ensureLayout, workspaceGenerationPath } from './storage/fs-layout.js';
import type { WorkspaceEdgeEvidence } from './storage/lifecycle-bindings-workspace.js';
import { runObjectFactWrite } from './storage/lifecycle-commit-p03.js';
import { applyScopedMigrations } from './storage/migrate.js';
import { CORE_CALLER } from './storage/storage-caller.js';
import { WorkspaceOwnerMembershipRemovedError } from './storage/workspace-owner-records.js';
import { coreTarget, workspaceTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import {
  createWorkspaceOffMain,
  ensurePersonalWorkspace,
  readWorkspaceMemberStatusOffMain,
  recoverRestoringWorkspaces,
  removeWorkspaceMemberOffMain,
  transferWorkspaceOwnershipOffMain,
} from './workspace-provisioning.js';

const tempRoots: string[] = [];

function createTestRoot(): {
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-lifecycle-'));
  tempRoots.push(dataRoot);
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  applyScopedMigrations({ scope: 'core', sqlite: core.sqlite, dataRoot });
  core.sqlite.close();

  const seedUser = (userId: string, email: string) => {
    const db = openCoreDb(dataRoot);
    try {
      db.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
           VALUES (?, ?, ?, 1, 'human', 'active', 1734825600000, 1734825600000)`
        )
        .run(userId, email.split('@')[0]!, email);
    } finally {
      db.sqlite.close();
    }
  };

  return { dataRoot, seedUser };
}

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Workspace lifecycle binding and off-Main provisioning (CLEAN-BASE-1222)', () => {
  it('blocks direct creation in Active state and blocks raw SQL on protected workspace_registry', () => {
    const { dataRoot, seedUser } = createTestRoot();
    const userId = allocateEntityId('usr');
    const wsId = allocateEntityId('ws');
    seedUser(userId, 'owner@example.invalid');

    const db = openCoreDb(dataRoot);
    try {
      const store = controlStoreFor(db.sqlite);
      expect(() =>
        store.write(
          (tx) =>
            runObjectFactWrite(tx, {
              kind: 'create',
              object: 'Workspace',
              ownerModule: 'Workspace',
              subjectKey: { workspaceId: wsId },
              initialState: 'Active',
              originalKey: `ws-illegal-create:${wsId}`,
              decide: () => ({
                authorized: true,
                data: { ownerUserId: userId, createdAt: '2026-12-22T00:00:00.000Z' },
              }),
            }),
          { ownerModule: 'Workspace', scope: 'core', allowedObjects: ['Workspace'] }
        )
      ).toThrow(LifecycleGateError);

      expect(() =>
        store.write(
          (tx) => {
            tx.run(
              `INSERT INTO workspace_registry
                 (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision, created_at, updated_at)
               VALUES (?, ?, 'active', 'active', 1, 0, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`,
              wsId,
              userId
            );
          },
          { ownerModule: 'Workspace', scope: 'core', allowedObjects: ['Workspace'] }
        )
      ).toThrow(/LIFECYCLE_BARRIER/);
    } finally {
      db.sqlite.close();
    }
  });

  it('provisions one personal Workspace across concurrent calls and never revives a removed owner', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const userId = allocateEntityId('usr');
    seedUser(userId, 'solo@example.invalid');

    const ids = await Promise.all(
      Array.from({ length: 4 }, () => ensurePersonalWorkspace(dataRoot, userId))
    );
    expect(new Set(ids).size).toBe(1);
    const workspaceId = ids[0]!;

    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    expect(reg).toMatchObject({
      kind: 'registry',
      record: {
        workspaceId,
        ownerUserId: userId,
        status: 'active',
        lifecycleState: 'active',
        activeDbGeneration: 1,
      },
    });
    const personal = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'personal-workspace',
      userId,
    });
    expect(personal).toEqual({ kind: 'personal-workspace', workspaceId, bound: true });
    const member = await readWorkspaceMemberStatusOffMain(dataRoot, workspaceId, userId);
    expect(member?.status).toBe('active');

    // Simulate a retained removed owner membership: ensurePersonalWorkspace must refuse and never revive.
    await shutdownAllCoreStorageClients();
    const gen1Path = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const wsRaw = new Database(gen1Path);
    try {
      wsRaw
        .prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = '2026-12-22T01:00:00.000Z', revision = revision + 1
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(workspaceId, userId);
    } finally {
      wsRaw.close();
    }

    await expect(ensurePersonalWorkspace(dataRoot, userId)).rejects.toThrow(
      WorkspaceOwnerMembershipRemovedError
    );
    const stillRemoved = await readWorkspaceMemberStatusOffMain(dataRoot, workspaceId, userId);
    expect(stillRemoved?.status).toBe('removed');
  });

  it('recovers interrupted Restoring Workspaces on boot (W1 if staged, W3 if unstaged)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const stagedUser = allocateEntityId('usr');
    const unstagedUser = allocateEntityId('usr');
    seedUser(stagedUser, 'staged@example.invalid');
    seedUser(unstagedUser, 'unstaged@example.invalid');

    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    // 1. Reserve + stage gen_1, crash before W1 -> boot recovery completes W1 and binds personal_workspace_id.
    const stagedReserved = await client.write(
      core,
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId: stagedUser } }
    );
    expect(stagedReserved.value.lifecycleState).toBe('restoring');
    await client.write(core, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot,
        workspaceId: stagedReserved.value.workspaceId,
        ownerUserId: stagedUser,
        generation: 1,
        name: 'Personal',
        workspaceKind: 'personal',
      },
    });

    // 2. Reserve only (no gen_1 on disk), crash -> boot recovery aborts via W3 -> Deleted.
    const unstagedReserved = await client.write(
      core,
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId: unstagedUser } }
    );
    expect(unstagedReserved.value.lifecycleState).toBe('restoring');

    await recoverRestoringWorkspaces(dataRoot);

    const stagedAfter = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: stagedReserved.value.workspaceId,
    });
    expect(stagedAfter).toMatchObject({
      kind: 'registry',
      record: {
        lifecycleState: 'active',
        activeDbGeneration: 1,
      },
    });
    const stagedPersonal = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'personal-workspace',
      userId: stagedUser,
    });
    expect(stagedPersonal).toEqual({
      kind: 'personal-workspace',
      workspaceId: stagedReserved.value.workspaceId,
      bound: true,
    });

    const unstagedAfter = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: unstagedReserved.value.workspaceId,
    });
    expect(unstagedAfter).toMatchObject({
      kind: 'registry',
      record: {
        lifecycleState: 'deleted',
        status: 'deleted',
        activeDbGeneration: null,
      },
    });
    expect(
      existsSync(
        workspaceGenerationPath(
          join(dataRoot, 'workspaces', unstagedReserved.value.workspaceId),
          unstagedReserved.value.workspaceId,
          1
        )
      )
    ).toBe(false);

    // Terminal Deleted row refuses further transitions and fact updates.
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleTransition, {
        caller: CORE_CALLER,
        transition: {
          workspaceId: unstagedReserved.value.workspaceId,
          edgeId: 'W6',
          expectedRegistryRevision:
            unstagedAfter.kind === 'registry' ? unstagedAfter.record!.registryRevision : 1,
          originalKey: 'illegal-revive',
        },
      })
    ).rejects.toThrow(LifecycleGateError);

    // Next sign-in for unstagedUser allocates a fresh personal Workspace cleanly.
    const freshPersonalId = await ensurePersonalWorkspace(dataRoot, unstagedUser);
    expect(freshPersonalId).not.toBe(unstagedReserved.value.workspaceId);
  });

  it('enforces idempotency, W4/W5/W6/W8/W9 lifecycle edges, and transfer-vs-remove serialization', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    seedUser(ownerId, 'owner@example.invalid');
    seedUser(memberId, 'member@example.invalid');

    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };
    const adminCaller = { kind: 'user' as const, userId: ownerId, isDeploymentAdministrator: true };

    const createReqId = randomUUID();
    const created = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      ownerUserId: ownerId,
      name: 'Alpha',
      requestId: createReqId,
    });
    const replayed = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      ownerUserId: ownerId,
      name: 'Alpha',
      requestId: createReqId,
    });
    expect(replayed.id).toBe(created.id);

    await expect(
      createWorkspaceOffMain(dataRoot, {
        caller: ownerCaller,
        ownerUserId: ownerId,
        name: 'Different Name',
        requestId: createReqId,
      })
    ).rejects.toThrow(/already used|conflict/i);

    // Admit member via invitation create + accept, then race ownership transfer against member removal.
    const wsTarget = await workspaceTarget(dataRoot, created.id, { access: 'write' });
    const client = getCoreStorageClient(dataRoot);
    const invId = allocateEntityId('inv');
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationCreate, {
      caller: ownerCaller,
      create: {
        workspaceId: created.id,
        invitationId: invId,
        requestId: randomUUID(),
        inviterUserId: ownerId,
        inviteeUserId: memberId,
        codeDigest: null,
        expiresAt: null,
      },
    });
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationAccept, {
      caller: { kind: 'user', userId: memberId, isDeploymentAdministrator: false },
      transition: {
        workspaceId: created.id,
        invitationId: invId,
        requestId: randomUUID(),
        actorUserId: memberId,
        expectedRevision: 1,
      },
    });

    const beforeRace = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: created.id,
    });
    const revBeforeRace = beforeRace.kind === 'registry' ? beforeRace.record!.registryRevision : 0;

    const settled = await Promise.allSettled([
      transferWorkspaceOwnershipOffMain(dataRoot, {
        caller: ownerCaller,
        workspaceId: created.id,
        actorUserId: ownerId,
        targetUserId: memberId,
        requestId: randomUUID(),
        expectedRegistryRevision: revBeforeRace,
      }),
      removeWorkspaceMemberOffMain(dataRoot, {
        caller: adminCaller,
        mode: 'remove',
        workspaceId: created.id,
        actorUserId: ownerId,
        memberUserId: memberId,
        requestId: randomUUID(),
        expectedRevision: 1,
      }),
    ]);
    const succeeded = settled.filter((item) => item.status === 'fulfilled');
    expect(succeeded).toHaveLength(1);

    const afterRace = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: created.id,
    });
    const liveOwnerId = afterRace.kind === 'registry' ? afterRace.record!.ownerUserId : '';
    const liveOwnerMember = await readWorkspaceMemberStatusOffMain(
      dataRoot,
      created.id,
      liveOwnerId
    );
    expect(liveOwnerMember?.status).toBe('active');

    // Walk W4 -> Archiving -> W5 -> Archived -> W6 -> Active -> W4 -> W9 -> Active -> W4 -> W5 -> W8 -> Deleted.
    const core = coreTarget(dataRoot);
    let rev = afterRace.kind === 'registry' ? afterRace.record!.registryRevision : 0;
    const drained = {
      kind: 'drained',
      generation: 1,
      unfinishedWork: 0,
      unfinishedHosting: 0,
      databaseClosed: true,
    } as const;
    const enough = {
      W4: undefined,
      W5: drained,
      W6: { kind: 'readable', generation: 1 },
      W8: { kind: 'closed', generation: 1 },
      W9: { kind: 'readable', generation: 1 },
    } as const;
    const step = async (
      edgeId: 'W4' | 'W5' | 'W6' | 'W8' | 'W9',
      deleteAfter?: boolean,
      evidence: WorkspaceEdgeEvidence | undefined = enough[edgeId]
    ) => {
      const out = await client.write(core, workspaceStorageOperations.ops.lifecycleTransition, {
        caller: CORE_CALLER,
        transition: {
          workspaceId: created.id,
          edgeId,
          expectedRegistryRevision: rev,
          ...(deleteAfter !== undefined ? { deleteAfter } : {}),
          originalKey: `ws-step:${created.id}:${edgeId}:${rev}`,
          evidence,
        },
      });
      rev = out.value.registryRevision;
      return out.value;
    };

    expect((await step('W4', false)).lifecycleState).toBe('archiving');
    // Archiving ends only on an examination of this database that found nothing unfinished.
    for (const evidence of [
      { kind: 'readable', generation: 1 },
      { ...drained, generation: 2 },
      { ...drained, unfinishedWork: 1 },
      { ...drained, unfinishedHosting: 1 },
      { ...drained, databaseClosed: false },
    ] as const) {
      await expect(step('W5', undefined, evidence)).rejects.toThrow(LifecycleGateError);
    }
    expect((await step('W5')).lifecycleState).toBe('archived');
    expect((await step('W6')).lifecycleState).toBe('active');
    expect((await step('W4', true)).status).toBe('deleting');
    expect((await step('W9')).lifecycleState).toBe('active');
    expect((await step('W4', false)).lifecycleState).toBe('archiving');
    expect((await step('W5')).lifecycleState).toBe('archived');
    expect((await step('W8')).lifecycleState).toBe('deleted');
  });
});
