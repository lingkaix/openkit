import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { workspaceHistory } from './runtime/work-history.js';
import { createThread, createTurn, endTurn } from './runtime/work-history-writes.js';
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
  archiveWorkspaceOffMain,
  unarchiveWorkspaceOffMain,
} from './workspace-lifecycle-service.js';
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
      name: 'Alpha',
      requestId: createReqId,
    });
    const replayed = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      name: 'Alpha',
      requestId: createReqId,
    });
    expect(replayed.id).toBe(created.id);

    await expect(
      createWorkspaceOffMain(dataRoot, {
        caller: ownerCaller,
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
        targetUserId: memberId,
        requestId: randomUUID(),
        expectedRegistryRevision: revBeforeRace,
      }),
      removeWorkspaceMemberOffMain(dataRoot, {
        caller: adminCaller,
        mode: 'remove',
        workspaceId: created.id,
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
    const examined = () => ({ workspaceId: created.id, registryRevision: rev, generation: 1 });
    const drained = () => ({
      ...examined(),
      kind: 'drained' as const,
      unfinishedWork: 0,
      unfinishedHosting: 0,
      databaseClosed: true,
    });
    const enough = {
      W4: () => undefined,
      W5: drained,
      W6: () => ({ ...examined(), kind: 'readable' as const }),
      W8: () => ({ ...examined(), kind: 'closed' as const }),
      W9: () => ({ ...examined(), kind: 'readable' as const }),
    };
    const step = async (
      edgeId: 'W4' | 'W5' | 'W6' | 'W8' | 'W9',
      deleteAfter?: boolean,
      evidence: WorkspaceEdgeEvidence | undefined = enough[edgeId]()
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
      { ...examined(), kind: 'readable' as const },
      { ...drained(), generation: 2 },
      { ...drained(), unfinishedWork: 1 },
      { ...drained(), unfinishedHosting: 1 },
      { ...drained(), databaseClosed: false },
      // Every new Workspace starts at generation 1, so the generation alone does not name one.
      { ...drained(), workspaceId: allocateEntityId('ws') },
      { ...drained(), registryRevision: rev - 1 },
    ]) {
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

  it('enforces W2 abort predecessor preservation (A1) and blocks create replay during W7 (A2)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const ownerId = allocateEntityId('usr');
    seedUser(ownerId, 'a1a2@example.invalid');
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };

    const createReqId = randomUUID();
    const created = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      name: 'Guarded',
      requestId: createReqId,
    });
    const threadId = allocateEntityId('th');
    await createThread(workspaceHistory(dataRoot, created.id, CORE_CALLER), {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: created.id },
      name: 'Retained Thread',
      preview: 'Retained Thread',
      visibility: 'workspace',
      status: 'active',
      entryPath: 'conversation',
      createdAt: '2026-12-22T01:00:00.000Z',
      updatedAt: '2026-12-22T01:00:00.000Z',
    } as never);

    await archiveWorkspaceOffMain(dataRoot, { caller: ownerCaller, workspaceId: created.id });
    const archived = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: created.id,
    });
    expect(archived.kind === 'registry' && archived.record?.lifecycleState).toBe('archived');
    const archivedRev = archived.kind === 'registry' ? archived.record!.registryRevision : 0;

    // Enter W7 (Archived -> Restoring with active_db_generation = 1).
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);
    const w7 = await client.write(core, workspaceStorageOperations.ops.lifecycleTransition, {
      caller: CORE_CALLER,
      transition: {
        workspaceId: created.id,
        edgeId: 'W7',
        expectedRegistryRevision: archivedRev,
        originalKey: `w7-test:${created.id}`,
        evidence: {
          kind: 'readable',
          workspaceId: created.id,
          registryRevision: archivedRev,
          generation: 1,
        },
      },
    });
    expect(w7.value.lifecycleState).toBe('restoring');
    expect(w7.value.activeDbGeneration).toBe(1);

    const gen1Path = workspaceGenerationPath(
      join(dataRoot, 'workspaces', created.id),
      created.id,
      1
    );
    const gen2Path = workspaceGenerationPath(
      join(dataRoot, 'workspaces', created.id),
      created.id,
      2
    );
    const gen1SizeBefore = statSync(gen1Path).size;
    expect(gen1SizeBefore).toBeGreaterThan(0);

    // A2: repeating identical workspace.create during W7 must refuse 409 without staging or activating gen 2.
    await expect(
      createWorkspaceOffMain(dataRoot, {
        caller: ownerCaller,
        name: 'Guarded',
        requestId: createReqId,
      })
    ).rejects.toThrow(/overwrite-restore|conflict/i);
    expect(existsSync(gen2Path)).toBe(false);

    // Direct generationStage over a W7 Restoring row must also refuse.
    await expect(
      client.write(core, workspaceStorageOperations.ops.generationStage, {
        caller: CORE_CALLER,
        stage: {
          dataRoot,
          workspaceId: created.id,
          ownerUserId: ownerId,
          generation: 2,
          name: 'Guarded',
          workspaceKind: 'general',
        },
      })
    ).rejects.toThrow();

    // A1: passing a caller-named generation to lifecycleAbortCreate is rejected by strict validation,
    // and valid W2 abort leaves predecessor gen 1 completely intact.
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleAbortCreate, {
        caller: CORE_CALLER,
        abort: {
          dataRoot,
          workspaceId: created.id,
          generation: 1,
          expectedRegistryRevision: w7.value.registryRevision,
        },
      } as never)
    ).rejects.toThrow();

    const aborted = await client.write(core, workspaceStorageOperations.ops.lifecycleAbortCreate, {
      caller: CORE_CALLER,
      abort: {
        dataRoot,
        workspaceId: created.id,
        expectedRegistryRevision: w7.value.registryRevision,
      },
    });
    expect(aborted.value.lifecycleState).toBe('archived');
    expect(aborted.value.activeDbGeneration).toBe(1);
    expect(existsSync(gen1Path)).toBe(true);
    expect(statSync(gen1Path).size).toBe(gen1SizeBefore);
  });

  it('removes second W1 decider (A3), blocks W5 with a running Turn (A4), and preserves recovery create audit (B1)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const ownerId = allocateEntityId('usr');
    seedUser(ownerId, 'a3a4b1@example.invalid');
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };

    // A3: privateWorkspace operation no longer exists; personal binding refuses general Workspaces.
    expect('privateWorkspace' in workspaceStorageOperations.ops).toBe(false);
    const personalId = await ensurePersonalWorkspace(dataRoot, ownerId);

    // B1: reserve + stage a general Workspace, then boot-recover -> Active + workspace.create audit recorded!
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);
    const recoverReqId = randomUUID();
    const reserved = await client.write(
      core,
      workspaceStorageOperations.ops.workspaceCreateReserve,
      {
        caller: ownerCaller,
        create: { requestId: recoverReqId, name: 'BootRecovered' },
      }
    );
    expect(reserved.value.lifecycleState).toBe('restoring');
    const generalId = reserved.value.workspaceId;

    // A3: lifecycleActivate refuses without a verified staged generation and refuses personal-binding a general Workspace.
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
        caller: CORE_CALLER,
        activate: {
          dataRoot,
          workspaceId: generalId,
          generation: 1,
          expectedRegistryRevision: reserved.value.registryRevision,
        },
      })
    ).rejects.toThrow();

    await client.write(core, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot,
        workspaceId: generalId,
        ownerUserId: ownerId,
        generation: 1,
        name: 'BootRecovered',
        workspaceKind: 'general',
      },
    });

    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
        caller: CORE_CALLER,
        activate: {
          dataRoot,
          workspaceId: generalId,
          generation: 1,
          expectedRegistryRevision: reserved.value.registryRevision,
          bindPersonalForUserId: ownerId,
        },
      })
    ).rejects.toThrow();

    await recoverRestoringWorkspaces(dataRoot);
    const recoveredReg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: generalId,
    });
    expect(recoveredReg.kind === 'registry' && recoveredReg.record?.lifecycleState).toBe('active');
    const stillPersonal = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'personal-workspace',
      userId: ownerId,
    });
    expect(stillPersonal).toEqual({
      kind: 'personal-workspace',
      workspaceId: personalId,
      bound: true,
    });

    // Verify B1: exactly 1 workspace.create audit event with original owner and requestId.
    const coreInspect = openCoreDb(dataRoot);
    try {
      const audits = coreInspect.sqlite
        .prepare(
          `SELECT json_extract(actor_json, '$.id') AS actor_id, request_id
           FROM audit_events
           WHERE workspace_id = ? AND action = 'workspace.create'`
        )
        .all(generalId) as Array<{ actor_id: string; request_id: string }>;
      expect(audits).toEqual([{ actor_id: ownerId, request_id: recoverReqId }]);
    } finally {
      coreInspect.sqlite.close();
    }

    // A4: start a real Turn through History -> archiveWorkspaceOffMain MUST refuse W5 while Turn is running.
    const history = workspaceHistory(dataRoot, generalId, CORE_CALLER);
    const wsOwner = { kind: 'workspace' as const, workspaceId: generalId };
    const threadId = allocateEntityId('th');
    await createThread(history, {
      id: threadId,
      owner: wsOwner,
      name: 'Live Work',
      preview: 'Live Work',
      visibility: 'workspace',
      status: 'active',
      entryPath: 'conversation',
      createdAt: '2026-12-22T02:00:00.000Z',
      updatedAt: '2026-12-22T02:00:00.000Z',
    } as never);
    const turnId = allocateEntityId('tu');
    await createTurn(history, {
      turn: {
        id: turnId,
        threadId,
        owner: wsOwner,
        triggerActor: { kind: 'user', id: ownerId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Running work',
      start: true,
    });

    await expect(
      archiveWorkspaceOffMain(dataRoot, { caller: ownerCaller, workspaceId: generalId })
    ).rejects.toThrow();
    const whileRunning = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: generalId,
    });
    expect(whileRunning.kind === 'registry' && whileRunning.record?.lifecycleState).toBe(
      'archiving'
    );

    // Cancel blocked drain via W9, end the Turn, then archive succeeds through W4 -> W5 -> Archived.
    await unarchiveWorkspaceOffMain(dataRoot, { caller: ownerCaller, workspaceId: generalId });
    await endTurn(history, turnId, {
      outcome: 'completed',
      completedAt: '2026-12-22T02:00:05.000Z',
    });
    const archived = await archiveWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      workspaceId: generalId,
    });
    expect(archived.state).toBe('archived');
  });

  it('enforces unavoidable cross-DB membership/owner checks (A5) and caller-derived attribution (A6)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const outsiderId = allocateEntityId('usr');
    seedUser(ownerId, 'owner-a5@example.invalid');
    seedUser(memberId, 'member-a5@example.invalid');
    seedUser(outsiderId, 'outsider-a5@example.invalid');

    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };
    const memberCaller = {
      kind: 'user' as const,
      userId: memberId,
      isDeploymentAdministrator: false,
    };

    const created = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      name: 'DirectOpChecks',
      requestId: randomUUID(),
    });
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);
    const wsTarget = await workspaceTarget(dataRoot, created.id, { access: 'write' });

    // A5(1): Direct registered ownershipTransfer refuses active non-member (outsider).
    const regBefore = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: created.id,
    });
    const rev1 = regBefore.kind === 'registry' ? regBefore.record!.registryRevision : 0;
    await expect(
      client.write(core, workspaceStorageOperations.ops.ownershipTransfer, {
        caller: ownerCaller,
        transfer: {
          workspaceId: created.id,
          targetUserId: outsiderId,
          requestId: randomUUID(),
          expectedRegistryRevision: rev1,
        },
      })
    ).rejects.toThrow();

    // Invite & admit member, transfer ownership to member normally.
    const invId = allocateEntityId('inv');
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationCreate, {
      caller: ownerCaller,
      create: {
        workspaceId: created.id,
        invitationId: invId,
        requestId: randomUUID(),
        inviteeUserId: memberId,
        codeDigest: null,
        expiresAt: null,
      },
    });
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationAccept, {
      caller: memberCaller,
      transition: {
        workspaceId: created.id,
        invitationId: invId,
        requestId: randomUUID(),
        expectedRevision: 1,
      },
    });
    await transferWorkspaceOwnershipOffMain(dataRoot, {
      caller: ownerCaller,
      workspaceId: created.id,
      targetUserId: memberId,
      requestId: randomUUID(),
      expectedRegistryRevision: rev1,
    });

    // A5(2): Direct registered memberRemove rejects caller-supplied ownerUserId and refuses removing the live owner (memberId).
    await expect(
      client.write(wsTarget, workspaceStorageOperations.ops.memberRemove, {
        caller: memberCaller,
        remove: {
          mode: 'remove',
          workspaceId: created.id,
          ownerUserId: ownerId,
          memberUserId: memberId,
          requestId: randomUUID(),
          expectedRevision: 1,
        },
      } as never)
    ).rejects.toThrow();

    await expect(
      client.write(wsTarget, workspaceStorageOperations.ops.memberRemove, {
        caller: memberCaller,
        remove: {
          mode: 'remove',
          workspaceId: created.id,
          memberUserId: memberId,
          requestId: randomUUID(),
          expectedRevision: 1,
        },
      })
    ).rejects.toThrow();

    // A6: Direct registered memberRemove rejects caller-supplied actorUserId and attributes both audits strictly to caller.userId.
    await expect(
      client.write(wsTarget, workspaceStorageOperations.ops.memberRemove, {
        caller: memberCaller,
        remove: {
          mode: 'remove',
          workspaceId: created.id,
          actorUserId: outsiderId,
          memberUserId: ownerId,
          requestId: randomUUID(),
          expectedRevision: 1,
        },
      } as never)
    ).rejects.toThrow();

    const removeReqId = randomUUID();
    const removed = await removeWorkspaceMemberOffMain(dataRoot, {
      caller: memberCaller,
      mode: 'remove',
      workspaceId: created.id,
      memberUserId: ownerId,
      requestId: removeReqId,
      expectedRevision: 1,
    });
    expect(removed.status).toBe('removed');

    // Both Workspace audit and Server audit must name memberId (the acting caller), never outsiderId.
    const coreInspect = openCoreDb(dataRoot);
    try {
      const serverAudits = coreInspect.sqlite
        .prepare(
          `SELECT json_extract(actor_json, '$.id') AS actor_id
           FROM audit_events
           WHERE workspace_id = ? AND action = 'workspace.member.remove' AND request_id = ?`
        )
        .all(created.id, removeReqId) as Array<{ actor_id: string }>;
      expect(serverAudits).toEqual([{ actor_id: memberId }]);
    } finally {
      coreInspect.sqlite.close();
    }
    const gen1Path = workspaceGenerationPath(
      join(dataRoot, 'workspaces', created.id),
      created.id,
      1
    );
    const wsInspect = new Database(gen1Path, { readonly: true });
    try {
      const wsAudits = wsInspect
        .prepare(
          `SELECT json_extract(actor_json, '$.id') AS actor_id
           FROM audit_events
           WHERE workspace_id = ? AND action = 'workspace.member.remove' AND request_id = ?`
        )
        .all(created.id, removeReqId) as Array<{ actor_id: string }>;
      expect(wsAudits).toEqual([{ actor_id: memberId }]);
    } finally {
      wsInspect.close();
    }
  });
});
