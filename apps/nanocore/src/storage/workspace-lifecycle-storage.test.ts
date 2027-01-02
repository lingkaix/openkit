// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId, LifecycleGateError, writeRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import {
  computeBootReadinessSnapshot,
  createBootId,
  isScopeAdmitted,
  scopeAuthorityFailure,
  withScopeAdmissionReadiness,
} from '../bootstrap/readiness.js';
import {
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { publishActiveWorkspaceConfigFromS2Storage } from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import {
  createRuntimeConfigManager,
  hasInstalledWorkspaceSettings,
  loadStartupBootAndConfig,
} from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { getThread, getTurn, listTurnItems, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { previewCascadeImpact } from '../history/work-lineage.js';
import { OperationError } from '../operation-error.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import {
  archiveWorkspaceOffMain,
  deleteWorkspaceOffMain,
  unarchiveWorkspaceOffMain,
} from '../workspace/workspace-lifecycle-service.js';
import { WorkspaceOwnerMembershipRemovedError } from '../workspace/workspace-owner-records.js';
import {
  createWorkspaceOffMain,
  ensurePersonalWorkspace,
  readWorkspaceMemberStatusOffMain,
  recoverRestoringWorkspaces,
  removeWorkspaceMemberOffMain,
  transferWorkspaceOwnershipOffMain,
} from '../workspace/workspace-provisioning.js';
import { admittedServerPolicyWithHead } from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceStorageOperations,
} from '../workspace/workspace-storage-operations.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import {
  invalidateWorkspaceLifecycleProjection,
  openCoreDb,
  readWorkspaceLifecycleAtRoot,
} from './db.js';
import {
  coreDbPath,
  ensureLayout,
  ensureWorkspaceLayout,
  serverStoragePath,
  workspaceGenerationPath,
} from './fs-layout.js';
import type { WorkspaceEdgeEvidence } from './lifecycle-bindings-workspace.js';
import { runObjectFactWrite } from './lifecycle-commit-p03.js';
import { applyMigrations, stageNewWorkspaceGeneration } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { readWorkspaceIdentityInTx } from './workspace-identity-read.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const tempRoots: string[] = [];

/** The files that an unpublished database can leave: itself, its unfinished form and their side files. */
function candidateFiles(dataRoot: string, workspaceId: string): string[] {
  const path = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  return ['', '.creating'].flatMap((form) =>
    ['', '-wal', '-shm', '-journal'].map((side) => `${path}${form}${side}`)
  );
}

const present = (files: readonly string[]) => files.filter((file) => existsSync(file));

async function withPhysicalBlocker(
  dataRoot: string,
  workspaceId: string,
  ownerId: string,
  check: () => Promise<void>
) {
  const hostSeed = new Database(serverStoragePath(dataRoot, 'nanohost'), { fileMustExist: true });
  try {
    hostSeed
      .prepare(
        `INSERT INTO sandbox_participants (
             workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
             agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
             principal_id, role, sharing_group, exposure_digest, exposure_version,
             physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
             attempt_id, harness_handle_id, harness_instance_id, harness_sequence, state, schema_version
           ) VALUES (
             ?, 1, 'sbx_1', 'inc_1', 'part_1',
             'ag_1', 'th_1', 'tu_1', 'occ_1', 1,
             ?, 'worker', 'default', 'sha256:0000', 'v1',
             'pg_1', 'launch_1', 'sha256:1111', 'place_1',
             'att_1', 'hh_1', 'hi_1', 1, 'claimed', 1
           )`
      )
      .run(workspaceId, ownerId);

    await check();
    expect(
      hostSeed
        .prepare(
          "SELECT state FROM sandbox_participants WHERE workspace_id=? AND participant_id='part_1'"
        )
        .get(workspaceId)
    ).toEqual({ state: 'claimed' });
    expect(
      hostSeed
        .prepare(
          "DELETE FROM sandbox_participants WHERE workspace_id=? AND participant_id='part_1'"
        )
        .run(workspaceId).changes
    ).toBe(1);
  } finally {
    hostSeed.close();
  }
}

function createTestRoot(): {
  readonly dataRoot: string;
  readonly seedUser: (userId: string, email: string) => void;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-lifecycle-'));
  tempRoots.push(dataRoot);
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  applyMigrations(core);
  core.sqlite.close();

  const seedUser = (userId: string, email: string) => {
    const db = openCoreDb(dataRoot);
    try {
      const createdAt = new Date(1734825600000);
      controlStoreFor(db.sqlite).write((tx) => {
        const created = applyControlBetterAuthInTx(
          tx,
          {
            kind: 'human-create',
            requireBootstrap: false,
            record: {
              id: userId,
              displayName: email.split('@')[0]!,
              email,
              emailVerified: true,
              image: null,
              createdAt,
              updatedAt: createdAt,
              kind: 'human',
              lastSeenAt: null,
              status: 'active',
              disabledAt: null,
            },
          },
          createdAt
        );
        if (!created.ok) {
          throw new Error(`Fixture User creation refused: ${created.refusal}`);
        }
      });
    } finally {
      db.sqlite.close();
    }
  };

  return { dataRoot, seedUser };
}

function seedServerPolicy(dataRoot: string): void {
  const db = openCoreDb(dataRoot);
  try {
    controlStoreFor(db.sqlite).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
  } finally {
    db.sqlite.close();
  }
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
          { binding: { ownerModule: 'Workspace', scope: 'core', allowedObjects: ['Workspace'] } }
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
          { binding: { ownerModule: 'Workspace', scope: 'core', allowedObjects: ['Workspace'] } }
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

  // A-STO-57
  it.each([
    { record: 'its own', bound: true },
    { record: 'another', bound: false },
  ])(
    'binds a person again to the personal Workspace whose record names $record Workspace: $bound',
    async ({ bound }) => {
      const { dataRoot, seedUser } = createTestRoot();
      const userId = allocateEntityId('usr');
      seedUser(userId, 'solo@example.invalid');
      const workspaceId = await ensurePersonalWorkspace(dataRoot, userId);
      await shutdownAllCoreStorageClients();
      const core = new Database(coreDbPath(dataRoot));
      try {
        core.prepare('UPDATE users SET personal_workspace_id = NULL WHERE id = ?').run(userId); // write-time-exception: a lost binding has no owner operation
      } finally {
        core.close();
      }
      if (!bound) {
        const workspace = new Database(
          workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
        );
        try {
          workspace
            .prepare("UPDATE control_workspaces SET record_json = json_set(record_json, '$.id', ?)")
            .run(allocateEntityId('ws')); // write-time-exception: damage
        } finally {
          workspace.close();
        }
      }

      const again = ensurePersonalWorkspace(dataRoot, userId);
      if (bound) await expect(again).resolves.toBe(workspaceId);
      else await expect(again).rejects.toMatchObject({ code: 'recovery_required' });
      expect(
        await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'personal-workspace', userId })
      ).toMatchObject({ workspaceId, bound });
    }
  );

  it('coordinates concurrent first sessions, propagates non-damage publication failures, and enforces membership checks under damaged settings on the session path', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const userId = allocateEntityId('usr');
    seedUser(userId, 'session-owner@example.invalid');

    const { initialSnapshot, runtimeConfig } = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'server', BETTER_AUTH_SECRET: 's'.repeat(32) },
    });
    let publishCalls = 0;
    let activePublishes = 0;
    let maxConcurrentPublishes = 0;
    const publishActiveWorkspace = async (wsId: string) => {
      publishCalls += 1;
      activePublishes += 1;
      maxConcurrentPublishes = Math.max(maxConcurrentPublishes, activePublishes);
      try {
        await publishActiveWorkspaceConfigFromS2Storage(dataRoot, runtimeConfig, wsId);
      } finally {
        activePublishes -= 1;
      }
    };
    const isWorkspacePublished = (wsId: string) =>
      hasInstalledWorkspaceSettings(runtimeConfig.current(), wsId);

    // 1. Six concurrent first-time session admissions share one single-flight attempt and publish once.
    const concurrentIds = await Promise.all(
      Array.from({ length: 6 }, () =>
        ensurePersonalWorkspace(dataRoot, userId, {
          entry: 'session',
          publishActiveWorkspace,
          isWorkspacePublished,
        })
      )
    );
    expect(new Set(concurrentIds).size).toBe(1);
    const workspaceId = concurrentIds[0]!;
    expect(publishCalls).toBe(1);
    expect(maxConcurrentPublishes).toBe(1);
    expect(isWorkspacePublished(workspaceId)).toBe(true);

    // 2. Deterministic publicationSeq exhaustion in publishActiveWorkspaceConfigFromS2Storage propagates on session without recording a hold.
    const freshRuntime = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
    });
    const realSeq = freshRuntime.workspacePublicationSeq.bind(freshRuntime);
    freshRuntime.workspacePublicationSeq = (wsId: string) => {
      const observed = realSeq(wsId);
      freshRuntime.reloadRecoveredWorkspaceFromSql(wsId, {
        workspaceName: 'Concurrent refresh',
        workspaceSettings: {
          revisionId: 'cfg_1',
          documentDigest: 'sha256:0000',
          document: WorkspaceSettingsConfigV2Schema.parse({ schemaVersion: 2 }),
        },
        workspaceDataSources: null,
        workspaceMcpCatalog: null,
      });
      return observed;
    };
    await expect(
      ensurePersonalWorkspace(dataRoot, userId, {
        entry: 'session',
        publishActiveWorkspace: (wsId) =>
          publishActiveWorkspaceConfigFromS2Storage(dataRoot, freshRuntime, wsId).then(
            () => undefined
          ),
        isWorkspacePublished: () => false,
      })
    ).rejects.toThrow('configuration changed repeatedly before activation settled');
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
    expect(scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)).toBeUndefined();

    // 3. Missing Core database during Workspace config activation and unattributed recovery_required with an unknown cause both propagate on session without recording a hold.
    const emptyCoreRoot = join(dataRoot, 'missing-core-root');
    ensureLayout(emptyCoreRoot);
    await expect(
      ensurePersonalWorkspace(dataRoot, userId, {
        entry: 'session',
        publishActiveWorkspace: (wsId) =>
          publishActiveWorkspaceConfigFromS2Storage(emptyCoreRoot, freshRuntime, wsId).then(
            () => undefined
          ),
        isWorkspacePublished: () => false,
      })
    ).rejects.toThrow('Core database is unavailable while activating Workspace');
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);

    await expect(
      ensurePersonalWorkspace(dataRoot, userId, {
        entry: 'session',
        publishActiveWorkspace: async () => {
          throw new OperationError('recovery_required', 'Unattributed publication failure.', 409, {
            cause: new Error('unknown-non-damage-cause'),
          });
        },
        isWorkspacePublished: () => false,
      })
    ).rejects.toThrow('Unattributed publication failure.');
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);

    // 4. Verified damaged control_workspaces identity allows session admission only while owner membership is active, and still fails closed when owner membership is removed.
    await shutdownAllCoreStorageClients();
    const gen1Path = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const corruptSettingsDb = new Database(gen1Path, { fileMustExist: true });
    try {
      corruptSettingsDb
        .prepare('UPDATE control_workspaces SET record_json = ? WHERE id = ?')
        .run('{}', workspaceId); // write-time-exception: corrupt control_workspaces JSON payload to verify damaged identity publication handling on session start
    } finally {
      corruptSettingsDb.close();
    }

    const unhydratedRuntime = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
    });
    await expect(
      ensurePersonalWorkspace(dataRoot, userId, {
        entry: 'session',
        publishActiveWorkspace: (wsId) =>
          publishActiveWorkspaceConfigFromS2Storage(dataRoot, unhydratedRuntime, wsId).then(
            () => undefined
          ),
        isWorkspacePublished: (wsId) =>
          hasInstalledWorkspaceSettings(unhydratedRuntime.current(), wsId),
      })
    ).resolves.toBe(workspaceId);
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);

    await shutdownAllCoreStorageClients();
    const removeOwnerDb = new Database(gen1Path, { fileMustExist: true });
    try {
      removeOwnerDb
        .prepare(
          `UPDATE workspace_members
           SET status = 'removed', removed_at = '2026-12-22T02:00:00.000Z', revision = revision + 1
           WHERE workspace_id = ? AND user_id = ?`
        )
        .run(workspaceId, userId); // write-time-exception: mark owner removed alongside missing settings head to verify membership check is not skipped
    } finally {
      removeOwnerDb.close();
    }

    await expect(
      ensurePersonalWorkspace(dataRoot, userId, {
        entry: 'session',
        publishActiveWorkspace: (wsId) =>
          publishActiveWorkspaceConfigFromS2Storage(dataRoot, unhydratedRuntime, wsId).then(
            () => undefined
          ),
        isWorkspacePublished: (wsId) =>
          hasInstalledWorkspaceSettings(unhydratedRuntime.current(), wsId),
      })
    ).rejects.toThrow(WorkspaceOwnerMembershipRemovedError);
  });

  it('leaves no database behind when a Workspace cannot be created, and creates the next one', async () => {
    // A-STO-58
    const { dataRoot, seedUser } = createTestRoot();
    const person = allocateEntityId('usr');
    seedUser(person, 'person@example.invalid');
    const { value: reserved } = await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId: person } }
    );
    ensureWorkspaceLayout(dataRoot, reserved.workspaceId);
    const files = candidateFiles(dataRoot, reserved.workspaceId);

    // The build itself fails.
    expect(() =>
      stageNewWorkspaceGeneration(
        files[0]!,
        (tx) => tx.run('INSERT INTO a_table_that_does_not_exist VALUES (1)'),
        () => undefined
      )
    ).toThrow('a_table_that_does_not_exist');
    expect(present(files)).toEqual([]);

    // A database is there, but it is not the one of this Workspace.
    writeFileSync(files[0]!, 'not a database');
    await expect(ensurePersonalWorkspace(dataRoot, person)).rejects.toThrow();
    expect(present(files)).toEqual([]);
    const failed = { kind: 'registry', workspaceId: reserved.workspaceId } as const;
    expect(await readCoreWorkspaceRegistryOffMain(dataRoot, failed)).toMatchObject({
      record: { lifecycleState: 'deleted', activeDbGeneration: null },
    });
    expect(await ensurePersonalWorkspace(dataRoot, person)).not.toBe(reserved.workspaceId);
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

    // 2. Reserve, crash while the database is built -> boot recovery aborts via W3 -> Deleted.
    const unstagedReserved = await client.write(
      core,
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId: unstagedUser } }
    );
    expect(unstagedReserved.value.lifecycleState).toBe('restoring');
    ensureWorkspaceLayout(dataRoot, unstagedReserved.value.workspaceId);
    const abandoned = candidateFiles(dataRoot, unstagedReserved.value.workspaceId);
    const unfinished = abandoned.filter((file) => /\.creating(-wal|-shm)?$/.test(file));
    for (const file of unfinished) writeFileSync(file, 'half of a database');
    expect(present(abandoned)).toHaveLength(3);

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
    // [C-W3]
    expect(unstagedAfter).toMatchObject({
      kind: 'registry',
      record: {
        lifecycleState: 'deleted',
        status: 'deleted',
        activeDbGeneration: null,
      },
    });
    expect(present(abandoned)).toEqual([]);

    // Terminal Deleted row refuses further transitions and fact updates.
    await expect(
      client.withWorkspaceFreeze(unstagedReserved.value.workspaceId, () =>
        client.write(core, workspaceStorageOperations.ops.lifecycleReopen, {
          caller: { kind: 'user', userId: unstagedUser, isDeploymentAdministrator: true },
          commit: {
            workspaceId: unstagedReserved.value.workspaceId,
            edgeId: 'W6',
            expectedRegistryRevision:
              unstagedAfter.kind === 'registry' ? unstagedAfter.record!.registryRevision : 1,
            requestId: randomUUID(),
          },
        })
      )
    ).rejects.toThrow(LifecycleGateError);

    // Next sign-in for unstagedUser allocates a fresh personal Workspace cleanly.
    const freshPersonalId = await ensurePersonalWorkspace(dataRoot, unstagedUser);
    expect(freshPersonalId).not.toBe(unstagedReserved.value.workspaceId);
  });

  it('keeps an unpublished candidate that Core cannot check, closes only that Workspace, and publishes it once readable', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const healthyUser = allocateEntityId('usr');
    const unreadableDbUser = allocateEntityId('usr');
    const busyDbUser = allocateEntityId('usr');
    const journalDbUser = allocateEntityId('usr');
    const newerDbUser = allocateEntityId('usr');
    for (const [id, name] of [
      [healthyUser, 'healthy'],
      [unreadableDbUser, 'unreadable-db'],
      [busyDbUser, 'busy-db'],
      [journalDbUser, 'journal-db'],
      [newerDbUser, 'newer-db'],
    ] as const) {
      seedUser(id, `${name}@example.invalid`);
    }

    const healthyWorkspaceId = await ensurePersonalWorkspace(dataRoot, healthyUser);
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    const stageCandidate = async (userId: string) => {
      const reserved = await client.write(
        core,
        workspaceStorageOperations.ops.personalWorkspaceReserve,
        { caller: CORE_CALLER, reserve: { userId } }
      );
      const workspaceId = reserved.value.workspaceId;
      await client.write(core, workspaceStorageOperations.ops.generationStage, {
        caller: CORE_CALLER,
        stage: {
          dataRoot,
          workspaceId,
          ownerUserId: userId,
          generation: 1,
          name: 'Personal',
          workspaceKind: 'personal',
        },
      });
      const dbPath = workspaceGenerationPath(
        join(dataRoot, 'workspaces', workspaceId),
        workspaceId,
        1
      );
      return { workspaceId, dbPath };
    };

    const unreadableDb = await stageCandidate(unreadableDbUser);
    const busyDb = await stageCandidate(busyDbUser);
    const journalDb = await stageCandidate(journalDbUser);
    const newerDb = await stageCandidate(newerDbUser);

    // Plant a real hot rollback -journal beside the DELETE-mode staged candidate.
    const journalPath = `${journalDb.dbPath}-journal`;
    let journalMainBefore!: Buffer;
    let journalSideBefore!: Buffer;
    const jdb = new Database(journalDb.dbPath, { fileMustExist: true });
    try {
      expect(jdb.pragma('journal_mode = DELETE', { simple: true })).toBe('delete');
      jdb.exec('BEGIN IMMEDIATE');
      jdb
        .prepare('UPDATE control_workspaces SET revision = revision + 1 WHERE id = ?')
        .run(journalDb.workspaceId); // write-time-exception: generate real hot rollback journal for uncommitted staged candidate check
      journalMainBefore = readFileSync(journalDb.dbPath);
      journalSideBefore = readFileSync(journalPath);
      jdb.exec('ROLLBACK');
    } finally {
      jdb.close();
    }
    expect(journalSideBefore.length).toBeGreaterThan(0);
    writeFileSync(journalDb.dbPath, journalMainBefore);
    writeFileSync(journalPath, journalSideBefore);

    // Mutate the newer-version candidate to represent a future release.
    const futureDb = new Database(newerDb.dbPath);
    futureDb
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('future_migration_hash', 9_999_999_999_999);
    futureDb.close();

    const snapshots = new Map<string, { db: Buffer }>();
    for (const candidate of [unreadableDb, busyDb, journalDb, newerDb]) {
      snapshots.set(candidate.workspaceId, {
        db: readFileSync(candidate.dbPath),
      });
    }

    const busyLock = new Database(busyDb.dbPath);
    busyLock.exec('BEGIN EXCLUSIVE');
    chmodSync(unreadableDb.dbPath, 0o000);

    try {
      try {
        await recoverRestoringWorkspaces(dataRoot);

        // Healthy sibling Workspace stays open and continues serving reads.
        expect(isScopeAdmitted(dataRoot, 'workspace', healthyWorkspaceId)).toBe(true);
        expect(
          (await readWorkspaceMemberStatusOffMain(dataRoot, healthyWorkspaceId, healthyUser))
            ?.status
        ).toBe('active');

        const readiness = withScopeAdmissionReadiness(
          computeBootReadinessSnapshot({ bootId: createBootId() }),
          dataRoot
        );
        expect(readiness.subsystems.storage.state).toBe('degraded');

        for (const [candidate, expectedCategory, expectedCode] of [
          [unreadableDb, 'unreadable', 'storage.scope-quarantined'],
          [busyDb, 'unavailable', 'storage.scope-unavailable'],
          [journalDb, 'unreadable', 'storage.scope-quarantined'],
          [newerDb, 'unsupported', 'storage.scope-quarantined'],
        ] as const) {
          const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
            kind: 'registry',
            workspaceId: candidate.workspaceId,
          });
          expect(reg).toMatchObject({
            kind: 'registry',
            record: { lifecycleState: 'restoring', activeDbGeneration: null },
          });
          expect(isScopeAdmitted(dataRoot, 'workspace', candidate.workspaceId)).toBe(false);
          const failure = scopeAuthorityFailure(dataRoot, 'workspace', candidate.workspaceId);
          expect(failure?.check).toBe('recovery');
          expect(failure?.reasonCategory).toBe(expectedCategory);
          const reason = readiness.subsystems.storage.reasons.find(
            (entry) =>
              entry.code === expectedCode &&
              entry.blocks.includes(`workspace:${candidate.workspaceId}`)
          );
          expect(reason).toBeDefined();
          expect(reason?.message).toContain('check=recovery');
          expect(reason?.message).toContain(`reason=${expectedCategory}.`);
          expect(reason?.message).toMatch(/being created could not be checked.*files are kept/i);
          expect(reason?.message).not.toContain(dataRoot);
          expect(reason?.message).not.toContain(candidate.dbPath);
        }
      } finally {
        if (existsSync(unreadableDb.dbPath)) chmodSync(unreadableDb.dbPath, 0o600);
        if (busyLock.open) {
          busyLock.exec('ROLLBACK');
          busyLock.close();
        }
      }

      // Every unverifiable candidate kept its database and rollback journal byte for byte.
      for (const candidate of [unreadableDb, busyDb, journalDb, newerDb]) {
        const before = snapshots.get(candidate.workspaceId)!;
        expect(readFileSync(candidate.dbPath).equals(before.db)).toBe(true);
      }
      expect(lstatSync(journalPath).isFile()).toBe(true);
      expect(readFileSync(journalPath).equals(journalSideBefore)).toBe(true);

      // A later start that can read the previously blocked candidates publishes them.
      await recoverRestoringWorkspaces(dataRoot);
      for (const candidate of [unreadableDb, busyDb]) {
        const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: candidate.workspaceId,
        });
        expect(reg).toMatchObject({
          kind: 'registry',
          record: { lifecycleState: 'active', activeDbGeneration: 1 },
        });
        expect(isScopeAdmitted(dataRoot, 'workspace', candidate.workspaceId)).toBe(true);
      }
      // Hot-journaled and newer-version candidates remain kept and quarantined with exact bytes.
      for (const [candidate, expectedCategory] of [
        [journalDb, 'unreadable'],
        [newerDb, 'unsupported'],
      ] as const) {
        const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: candidate.workspaceId,
        });
        expect(reg).toMatchObject({
          kind: 'registry',
          record: { lifecycleState: 'restoring', activeDbGeneration: null },
        });
        const before = snapshots.get(candidate.workspaceId)!;
        expect(readFileSync(candidate.dbPath).equals(before.db)).toBe(true);
        expect(isScopeAdmitted(dataRoot, 'workspace', candidate.workspaceId)).toBe(false);
        expect(scopeAuthorityFailure(dataRoot, 'workspace', candidate.workspaceId)).toMatchObject({
          check: 'recovery',
          reasonCategory: expectedCategory,
        });
      }
      expect(lstatSync(journalPath).isFile()).toBe(true);
      expect(readFileSync(journalPath).equals(journalSideBefore)).toBe(true);
    } finally {
      rmSync(journalPath, { force: true });
    }
  });

  it('keeps an unverifiable candidate across next sign-in and repeated workspace.create, leaves other Workspaces usable, and publishes once readable', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const personalUser = allocateEntityId('usr');
    const repeatUser = allocateEntityId('usr');
    const lateUser = allocateEntityId('usr');
    seedUser(personalUser, 'kept-personal@example.invalid');
    seedUser(repeatUser, 'kept-repeat@example.invalid');
    seedUser(lateUser, 'kept-late@example.invalid');

    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    const stagePersonal = async (userId: string) => {
      const reserved = await client.write(
        core,
        workspaceStorageOperations.ops.personalWorkspaceReserve,
        { caller: CORE_CALLER, reserve: { userId } }
      );
      const workspaceId = reserved.value.workspaceId;
      await client.write(core, workspaceStorageOperations.ops.generationStage, {
        caller: CORE_CALLER,
        stage: {
          dataRoot,
          workspaceId,
          ownerUserId: userId,
          generation: 1,
          name: 'Personal',
          workspaceKind: 'personal',
        },
      });
      const dbPath = workspaceGenerationPath(
        join(dataRoot, 'workspaces', workspaceId),
        workspaceId,
        1
      );
      return { workspaceId, dbPath };
    };

    // 1. Kept personal candidate: next sign-in / opening personal Workspace in the same Core
    // refuses cleanly without deleting files or reservation, other Workspaces stay usable,
    // and a new start after the obstacle is gone publishes it.
    const personal = await stagePersonal(personalUser);
    const personalDbBytes = readFileSync(personal.dbPath);
    chmodSync(personal.dbPath, 0o000);
    try {
      await recoverRestoringWorkspaces(dataRoot);
      const personalRefusal = await ensurePersonalWorkspace(dataRoot, personalUser).catch(
        (error: unknown) => error
      );
      expect(personalRefusal).toMatchObject({
        code: 'recovery_required',
        status: 409,
        message: expect.stringMatching(/could not be checked.*files are kept/i),
      });
      expect((personalRefusal as Error).message).not.toContain(dataRoot);
      expect(existsSync(personal.dbPath)).toBe(true);
      expect(
        await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: personal.workspaceId,
        })
      ).toMatchObject({
        kind: 'registry',
        record: { lifecycleState: 'restoring', activeDbGeneration: null },
      });

      const otherWorkspace = await createWorkspaceOffMain(dataRoot, {
        caller: { kind: 'user', userId: personalUser, isDeploymentAdministrator: false },
        name: 'Usable Sibling Workspace',
        requestId: randomUUID(),
      });
      expect(otherWorkspace.name).toBe('Usable Sibling Workspace');
    } finally {
      if (existsSync(personal.dbPath)) chmodSync(personal.dbPath, 0o600);
    }
    expect(readFileSync(personal.dbPath).equals(personalDbBytes)).toBe(true);
    await recoverRestoringWorkspaces(dataRoot);
    expect(await ensurePersonalWorkspace(dataRoot, personalUser)).toBe(personal.workspaceId);

    // 2. Kept ordinary candidate: repeated workspace.create with the same requestId in the same Core
    // refuses cleanly without deleting files or reservation, another workspace.create works,
    // and a new start after the obstacle is gone publishes it.
    const repeatCaller = {
      kind: 'user' as const,
      userId: repeatUser,
      isDeploymentAdministrator: false,
    };
    const createRequestId = randomUUID();
    const reservedOrdinary = await client.write(
      core,
      workspaceStorageOperations.ops.workspaceCreateReserve,
      {
        caller: repeatCaller,
        create: { requestId: createRequestId, name: 'Kept Ordinary Workspace' },
      }
    );
    const ordinaryId = reservedOrdinary.value.workspaceId;
    await client.write(core, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot,
        workspaceId: ordinaryId,
        ownerUserId: repeatUser,
        generation: 1,
        name: 'Kept Ordinary Workspace',
        workspaceKind: 'general',
      },
    });
    const ordinaryDbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', ordinaryId),
      ordinaryId,
      1
    );
    const ordinaryDbBytes = readFileSync(ordinaryDbPath);

    chmodSync(ordinaryDbPath, 0o000);
    try {
      await recoverRestoringWorkspaces(dataRoot);
      const createRefusal = await createWorkspaceOffMain(dataRoot, {
        caller: repeatCaller,
        name: 'Kept Ordinary Workspace',
        requestId: createRequestId,
      }).catch((error: unknown) => error);
      expect(createRefusal).toMatchObject({
        code: 'recovery_required',
        status: 409,
        message: expect.stringMatching(/could not be checked.*files are kept/i),
      });
      expect((createRefusal as Error).message).not.toContain(dataRoot);
      expect(existsSync(ordinaryDbPath)).toBe(true);
      expect(
        await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: ordinaryId,
        })
      ).toMatchObject({
        kind: 'registry',
        record: { lifecycleState: 'restoring', activeDbGeneration: null },
      });

      const freshOrdinary = await createWorkspaceOffMain(dataRoot, {
        caller: repeatCaller,
        name: 'Other Ordinary Workspace',
        requestId: randomUUID(),
      });
      expect(freshOrdinary.id).not.toBe(ordinaryId);
    } finally {
      if (existsSync(ordinaryDbPath)) chmodSync(ordinaryDbPath, 0o600);
    }
    expect(readFileSync(ordinaryDbPath).equals(ordinaryDbBytes)).toBe(true);

    await recoverRestoringWorkspaces(dataRoot);
    const publishedOrdinary = await createWorkspaceOffMain(dataRoot, {
      caller: repeatCaller,
      name: 'Kept Ordinary Workspace',
      requestId: createRequestId,
    });
    expect(publishedOrdinary.id).toBe(ordinaryId);
    expect(publishedOrdinary.name).toBe('Kept Ordinary Workspace');

    // 3. Even without a prior boot refusal, a late unreadable candidate is never discarded on retry.
    const lateCandidate = await stagePersonal(lateUser);
    const lateDbBytes = readFileSync(lateCandidate.dbPath);
    chmodSync(lateCandidate.dbPath, 0o000);
    try {
      const lateRefusal = await ensurePersonalWorkspace(dataRoot, lateUser).catch(
        (error: unknown) => error
      );
      expect(lateRefusal).toMatchObject({
        code: 'recovery_required',
        status: 409,
        message: expect.stringMatching(/could not be checked.*files are kept/i),
      });
      expect(existsSync(lateCandidate.dbPath)).toBe(true);
      expect(scopeAuthorityFailure(dataRoot, 'workspace', lateCandidate.workspaceId)).toMatchObject(
        { check: 'recovery', reasonCategory: 'unreadable' }
      );
      expect(
        await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: lateCandidate.workspaceId,
        })
      ).toMatchObject({
        kind: 'registry',
        record: { lifecycleState: 'restoring', activeDbGeneration: null },
      });
    } finally {
      if (existsSync(lateCandidate.dbPath)) chmodSync(lateCandidate.dbPath, 0o600);
    }
    expect(readFileSync(lateCandidate.dbPath).equals(lateDbBytes)).toBe(true);
    await recoverRestoringWorkspaces(dataRoot);
    expect(await ensurePersonalWorkspace(dataRoot, lateUser)).toBe(lateCandidate.workspaceId);
  });

  it('enforces idempotency, W4/W5/W6/W8/W9 lifecycle edges, and transfer-vs-remove serialization', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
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
        inviteeActive: true,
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
      W9: () => ({ ...examined(), kind: 'readable' as const }),
    };
    let archiveRequest = randomUUID();
    const step = async (
      edgeId: 'W4' | 'W5' | 'W6' | 'W9',
      deleteAfter?: boolean,
      evidence: WorkspaceEdgeEvidence | undefined = enough[edgeId]()
    ) => {
      if (edgeId === 'W4') archiveRequest = randomUUID();
      const ops = workspaceStorageOperations.ops;
      const op =
        edgeId === 'W4'
          ? ops.lifecycleArchiveCommit
          : edgeId === 'W5'
            ? ops.lifecycleArchiveFinish
            : ops.lifecycleReopen;
      const out = await client.withWorkspaceFreeze(created.id, () =>
        client.write(core, op, {
          caller: adminCaller,
          ...(edgeId === 'W4' ? { modelRole: null } : {}),
          commit: {
            dataRoot,
            workspaceId: created.id,
            edgeId,
            expectedRegistryRevision: rev,
            ...(deleteAfter !== undefined ? { deleteAfter } : {}),
            requestId: edgeId === 'W4' || edgeId === 'W5' ? archiveRequest : randomUUID(),
            evidence,
          },
        })
      );
      rev = out.value.registryRevision;
      return out.value;
    };

    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
        caller: adminCaller,
        modelRole: null,
        commit: {
          workspaceId: created.id,
          edgeId: 'W4',
          expectedRegistryRevision: rev,
          requestId: randomUUID(),
        },
      })
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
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
    await expect(step('W9')).rejects.toThrow(LifecycleGateError);
    await withPhysicalBlocker(dataRoot, created.id, ownerId, async () => {
      const reopened = await step('W9');
      expect(reopened.lifecycleState).toBe('active');
      expect(reopened.deleteAfter).toBe(false);
    });
    expect((await step('W4', false)).lifecycleState).toBe('archiving');
    expect((await step('W5')).lifecycleState).toBe('archived');
    const deleted = await deleteWorkspaceOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId: created.id,
      expectedRegistryRevision: rev,
      confirmation: `permanently-delete-workspace:${created.id}:${rev}`,
      requestId: randomUUID(),
    });
    expect(deleted.status).toBe('deleted');
    const afterDelete = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: created.id,
    });
    expect(afterDelete.kind === 'registry' && afterDelete.record?.lifecycleState).toBe('deleted');
  });

  it('enforces W2 abort predecessor preservation (A1) and blocks create replay during W7 (A2)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    seedServerPolicy(dataRoot);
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

    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: ownerCaller,
      workspaceId: created.id,
      modelRole: null,
    });
    const archived = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: created.id,
    });
    expect(archived.kind === 'registry' && archived.record?.lifecycleState).toBe('archived');
    const archivedRev = archived.kind === 'registry' ? archived.record!.registryRevision : 0;

    // Enter W7 (Archived -> Restoring with active_db_generation = 1) through the sole W7 owner.
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);
    const adminCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: true,
    };
    const w7BackupId = allocateEntityId('wsbak');
    const w7Backup = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId: created.id,
      backupId: w7BackupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const w7RequestId = randomUUID();
    const w7Command = {
      workspaceId: created.id,
      backupId: w7BackupId,
      acknowledgeLostSafety: true as const,
    };
    const w7PreservationId = allocateEntityId('wsbak');
    const w7Actor = seedRestoreActor(dataRoot, adminCaller);
    const w7 = await client.withWorkspaceFreeze(created.id, async (withinFreeze) => {
      const w7Preservation = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId: created.id,
        backupId: w7PreservationId,
        purpose: 'preservation',
        requestBinding: {
          command: 'workspace.backup-restore',
          requestId: w7RequestId,
          actorId: adminCaller.userId,
          inputHash: sha256CanonicalJson(w7Command),
        },
        withinFreeze,
      });
      const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
      expect(serverPolicy.headRevisionId).not.toBeNull();
      return client.write(core, workspaceStorageOperations.ops.restoreStartCommit, {
        caller: adminCaller,
        actor: w7Actor,
        start: {
          ...w7Command,
          dataRoot,
          expectedRegistryRevision: archivedRev,
          requestId: w7RequestId,
          sourceManifestDigest: w7Backup.capture!.manifestDigest,
          preservationBackupId: w7PreservationId,
          preservationManifestDigest: w7Preservation.capture!.manifestDigest,
          expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
          serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
            { finite: [], writes: [] },
            { removed: [], blocked: [] }
          ),
        },
      });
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
    const gen1DigestBefore = sha256Hex(readFileSync(gen1Path));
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
    // [C-W2]
    expect(aborted.value.lifecycleState).toBe('archived');
    expect(aborted.value.activeDbGeneration).toBe(1);
    expect(existsSync(gen1Path)).toBe(true);
    expect(statSync(gen1Path).size).toBe(gen1SizeBefore);
    expect(sha256Hex(readFileSync(gen1Path))).toBe(gen1DigestBefore);

    await unarchiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: ownerCaller,
      workspaceId: created.id,
    });
    const retainedThread = await getThread(
      workspaceHistory(dataRoot, created.id, CORE_CALLER),
      threadId
    );
    expect(retainedThread.id).toBe(threadId);
    expect(retainedThread.name).toBe('Retained Thread');
  });

  it('removes second W1 decider (A3), blocks W5 with a running Turn (A4), and preserves recovery create audit (B1)', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    const ownerId = allocateEntityId('usr');
    seedUser(ownerId, 'a3a4b1@example.invalid');
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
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
    await recordTurn(history, turnId, {
      items: [
        {
          id: allocateEntityId('it'),
          owner: wsOwner,
          threadId,
          turnId,
          createdAt: new Date().toISOString(),
          completedAt: null,
          type: 'tool-call',
          status: 'in_progress',
          tool: 'publish',
          server: null,
          arguments: {},
          result: null,
          error: null,
          durationMs: null,
        },
      ],
    });

    const runningPreview = await previewCascadeImpact(
      dataRoot,
      { workspaceId: generalId, action: 'workspace.archive' },
      ownerCaller
    );
    const waits = await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: ownerCaller,
      workspaceId: generalId,
      modelRole: null,
      confirmCascadeDigest: runningPreview.confirmationDigest,
    });
    expect(waits.state).toBe('archiving');
    const whileRunning = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: generalId,
    });
    expect(whileRunning.kind === 'registry' && whileRunning.record?.lifecycleState).toBe(
      'archiving'
    );

    // Cancel blocked drain via W9, end the Turn, then archive succeeds through W4 -> W5 -> Archived.
    const reopen = () =>
      unarchiveWorkspaceOffMain(dataRoot, {
        requestId: randomUUID(),
        caller: ownerCaller,
        workspaceId: generalId,
      });
    await expect(reopen()).rejects.toThrow();
    const blocked = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: generalId,
    });
    expect(blocked.kind === 'registry' && blocked.record?.lifecycleState).toBe('archiving');
    await withPhysicalBlocker(dataRoot, generalId, ownerId, async () => {
      expect((await reopen()).state).toBe('active');
      expect((await getTurn(history, turnId)).status).toBe('running');
    });
    await endTurn(history, turnId, {
      outcome: 'completed',
      completedAt: '2026-12-22T02:00:05.000Z',
    });
    expect((await getTurn(history, turnId)).status).toBe('cancelled');
    expect(await listTurnItems(history, turnId)).toContainEqual(
      expect.objectContaining({ status: 'failed', error: expect.stringContaining('unknown') })
    );
    const archived = await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: ownerCaller,
      workspaceId: generalId,
      modelRole: null,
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
        inviteeActive: true,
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

  it('resolves review2-n1-3b9ed6e8e A1-A3 and enforces complete W1-W9 edge guards', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    seedServerPolicy(dataRoot);
    const userA = allocateEntityId('usr');
    const userB = allocateEntityId('usr');
    const userC = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    seedUser(userA, 'user-a@example.invalid');
    seedUser(userB, 'user-b@example.invalid');
    seedUser(userC, 'user-c@example.invalid');
    seedUser(adminId, 'admin@example.invalid');

    const adminCaller = {
      kind: 'user' as const,
      userId: adminId,
      isDeploymentAdministrator: true,
    };
    const userBCaller = {
      kind: 'user' as const,
      userId: userB,
      isDeploymentAdministrator: false,
    };
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    // A1: workspace.lifecycle.transition no longer exists; W8 has one owner that seals Vault + writes audit.
    expect('lifecycleTransition' in workspaceStorageOperations.ops).toBe(false);
    const sealTarget = await createWorkspaceOffMain(dataRoot, {
      caller: adminCaller,
      name: 'VaultSealTarget',
      requestId: randomUUID(),
    });
    await archiveWorkspaceOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: adminCaller,
      workspaceId: sealTarget.id,
      modelRole: null,
    });
    const sealReg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: sealTarget.id,
    });
    const sealRev = sealReg.kind === 'registry' ? sealReg.record!.registryRevision : 0;
    const nowIso = new Date().toISOString();

    const delReqId = randomUUID();
    const deleted = await deleteWorkspaceOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId: sealTarget.id,
      expectedRegistryRevision: sealRev,
      confirmation: `permanently-delete-workspace:${sealTarget.id}:${sealRev}`,
      requestId: delReqId,
    });
    expect(deleted.status).toBe('deleted');

    const coreAfterDelete = openCoreDb(dataRoot);
    try {
      const reg = coreAfterDelete.sqlite
        .prepare(
          'SELECT status, lifecycle_state, active_db_generation FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(sealTarget.id) as {
        status: string;
        lifecycle_state: string;
        active_db_generation: number | null;
      };
      const deleteAudit = coreAfterDelete.sqlite
        .prepare(
          `SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id = ? AND action = 'workspace.delete' AND request_id = ?`
        )
        .get(sealTarget.id, delReqId) as { count: number };
      expect(reg).toEqual({
        status: 'deleted',
        lifecycle_state: 'deleted',
        active_db_generation: null,
      });
      expect(deleteAudit.count).toBe(1);
    } finally {
      coreAfterDelete.sqlite.close();
    }

    // A2(1): Personal reservation refuses staging with general kind; crafted general DB fails activate & recovery takes W3 Deleted.
    const personalRes = await client.write(
      core,
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId: userA } }
    );
    expect(personalRes.value.lifecycleState).toBe('restoring');
    await expect(
      client.write(core, workspaceStorageOperations.ops.generationStage, {
        caller: CORE_CALLER,
        stage: {
          dataRoot,
          workspaceId: personalRes.value.workspaceId,
          ownerUserId: userA,
          generation: 1,
          name: 'WrongKind',
          workspaceKind: 'general',
        },
      })
    ).rejects.toThrow();

    // Manually plant a valid-looking general DB on disk under the personal reservation and prove activate + recovery both refuse it.
    ensureWorkspaceLayout(dataRoot, personalRes.value.workspaceId);
    const spoofedPersonalGenPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', personalRes.value.workspaceId),
      personalRes.value.workspaceId,
      1
    );
    stageNewWorkspaceGeneration(
      spoofedPersonalGenPath,
      (wsTx) => {
        wsTx.run(
          'INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)',
          personalRes.value.workspaceId,
          JSON.stringify(
            writeRetainedV1({
              id: personalRes.value.workspaceId,
              name: 'SpoofedGeneral',
              kind: 'general',
              createdAt: nowIso,
              updatedAt: nowIso,
            })
          )
        );
        wsTx.run(
          `INSERT INTO workspace_members (
             workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`,
          personalRes.value.workspaceId,
          userA,
          nowIso,
          nowIso,
          nowIso
        );
        const wsSql: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            wsTx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            wsTx.all<T>(sql, ...params),
          run: (sql: string, ...params: unknown[]) => ({
            changes: wsTx.run(sql, ...params).changes,
          }),
        };
        const seedAuditId = allocateEntityId('aud');
        initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
          key: {
            scopeKind: 'workspace',
            ownerId: personalRes.value.workspaceId,
            kind: 'workspace.settings',
            instanceId: 'default',
          },
          origin: 'shipped-defaults',
          document: WorkspaceSettingsConfigV2Schema.parse({
            schemaVersion: 2,
            agents: [],
            internalRoles: [],
            roots: [],
          }),
          auditEventId: seedAuditId,
          publishedAt: nowIso,
          targetGeneration: 'gen_1',
        });
        initializeConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
          key: {
            scopeKind: 'workspace',
            ownerId: personalRes.value.workspaceId,
            kind: 'workspace.data-sources',
            instanceId: 'default',
          },
          origin: 'shipped-defaults',
          document: WorkspaceDataSourcesConfigV2Schema.parse({
            schemaVersion: 2,
            sources: [],
          }),
          auditEventId: seedAuditId,
          publishedAt: nowIso,
          targetGeneration: 'gen_1',
        });
        const seededIdentity = readWorkspaceIdentityInTx(wsTx, personalRes.value.workspaceId);
        expect(seededIdentity?.name).toBe('SpoofedGeneral');
        expect(seededIdentity?.settingsHead).not.toBeNull();
        const policyScope = {
          kind: 'workspace' as const,
          workspaceId: personalRes.value.workspaceId,
        };
        const seededPolicy = ensureInitialPolicyRevisionInTx(wsTx, policyScope);
        expect(readActiveCompiledPolicyInTx(wsTx, policyScope).headRevisionId).toBe(
          seededPolicy.revisionId
        );
      },
      () => undefined
    );

    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
        caller: CORE_CALLER,
        activate: {
          dataRoot,
          workspaceId: personalRes.value.workspaceId,
          generation: 1,
          expectedRegistryRevision: personalRes.value.registryRevision,
          bindPersonalForUserId: userA,
        },
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
      storageCheck: 'workspace-activate-kind-mismatch',
    });

    await recoverRestoringWorkspaces(dataRoot);
    const afterBadPersonalRecover = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: personalRes.value.workspaceId,
    });
    expect(
      afterBadPersonalRecover.kind === 'registry' && afterBadPersonalRecover.record?.lifecycleState
    ).toBe('deleted');

    // ensurePersonalWorkspace allocates a clean personal Workspace after the spoofed reservation was aborted via W3.
    const realPersonalId = await ensurePersonalWorkspace(dataRoot, userA);
    expect(realPersonalId).not.toBe(personalRes.value.workspaceId);

    // A2(2): General reservation refuses staging with personal kind; crafted personal DB fails activate & recovery takes W3 Deleted.
    const generalRes = await client.write(
      core,
      workspaceStorageOperations.ops.workspaceCreateReserve,
      {
        caller: userBCaller,
        create: { requestId: randomUUID(), name: 'GeneralReserved' },
      }
    );
    await expect(
      client.write(core, workspaceStorageOperations.ops.generationStage, {
        caller: CORE_CALLER,
        stage: {
          dataRoot,
          workspaceId: generalRes.value.workspaceId,
          ownerUserId: userB,
          generation: 1,
          name: 'SpoofedPersonal',
          workspaceKind: 'personal',
        },
      })
    ).rejects.toThrow();

    // A3: Archiving or unarchiving a Restoring Workspace refuses 409 and never reports success without transition.
    await expect(
      archiveWorkspaceOffMain(dataRoot, {
        requestId: randomUUID(),
        caller: adminCaller,
        workspaceId: generalRes.value.workspaceId,
        modelRole: null,
      })
    ).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict', status: 409 });
    await expect(
      unarchiveWorkspaceOffMain(dataRoot, {
        requestId: randomUUID(),
        caller: adminCaller,
        workspaceId: generalRes.value.workspaceId,
      })
    ).rejects.toMatchObject({ code: 'workspace_lifecycle_conflict', status: 409 });
    const stillRestoring = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: generalRes.value.workspaceId,
    });
    expect(stillRestoring.kind === 'registry' && stillRestoring.record?.lifecycleState).toBe(
      'restoring'
    );
    expect(stillRestoring.kind === 'registry' && stillRestoring.record?.registryRevision).toBe(1);

    // Plant a crafted personal DB on disk for generalRes -> lifecycleActivate refuses, recoverRestoringWorkspaces takes W3 Deleted.
    ensureWorkspaceLayout(dataRoot, generalRes.value.workspaceId);
    const spoofedGeneralGenPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', generalRes.value.workspaceId),
      generalRes.value.workspaceId,
      1
    );
    stageNewWorkspaceGeneration(
      spoofedGeneralGenPath,
      (wsTx) => {
        wsTx.run(
          'INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)',
          generalRes.value.workspaceId,
          JSON.stringify(
            writeRetainedV1({
              id: generalRes.value.workspaceId,
              name: 'SpoofedPersonal',
              kind: 'personal',
              createdAt: nowIso,
              updatedAt: nowIso,
            })
          )
        );
        wsTx.run(
          `INSERT INTO workspace_members (
             workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`,
          generalRes.value.workspaceId,
          userB,
          nowIso,
          nowIso,
          nowIso
        );
        const wsSql: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            wsTx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            wsTx.all<T>(sql, ...params),
          run: (sql: string, ...params: unknown[]) => ({
            changes: wsTx.run(sql, ...params).changes,
          }),
        };
        const seedAuditId = allocateEntityId('aud');
        initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
          key: {
            scopeKind: 'workspace',
            ownerId: generalRes.value.workspaceId,
            kind: 'workspace.settings',
            instanceId: 'default',
          },
          origin: 'shipped-defaults',
          document: WorkspaceSettingsConfigV2Schema.parse({
            schemaVersion: 2,
            agents: [],
            internalRoles: [],
            roots: [],
          }),
          auditEventId: seedAuditId,
          publishedAt: nowIso,
          targetGeneration: 'gen_1',
        });
        initializeConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
          key: {
            scopeKind: 'workspace',
            ownerId: generalRes.value.workspaceId,
            kind: 'workspace.data-sources',
            instanceId: 'default',
          },
          origin: 'shipped-defaults',
          document: WorkspaceDataSourcesConfigV2Schema.parse({
            schemaVersion: 2,
            sources: [],
          }),
          auditEventId: seedAuditId,
          publishedAt: nowIso,
          targetGeneration: 'gen_1',
        });
        const seededIdentity = readWorkspaceIdentityInTx(wsTx, generalRes.value.workspaceId);
        expect(seededIdentity?.name).toBe('SpoofedPersonal');
        expect(seededIdentity?.settingsHead).not.toBeNull();
        const policyScope = {
          kind: 'workspace' as const,
          workspaceId: generalRes.value.workspaceId,
        };
        const seededPolicy = ensureInitialPolicyRevisionInTx(wsTx, policyScope);
        expect(readActiveCompiledPolicyInTx(wsTx, policyScope).headRevisionId).toBe(
          seededPolicy.revisionId
        );
      },
      () => undefined
    );
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
        caller: CORE_CALLER,
        activate: {
          dataRoot,
          workspaceId: generalRes.value.workspaceId,
          generation: 1,
          expectedRegistryRevision: generalRes.value.registryRevision,
        },
      })
    ).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
      storageCheck: 'workspace-activate-kind-mismatch',
    });
    const wrong = candidateFiles(dataRoot, generalRes.value.workspaceId);
    expect(present(wrong)).toEqual([spoofedGeneralGenPath]);
    await recoverRestoringWorkspaces(dataRoot);
    expect(present(wrong)).toEqual([]);
    const afterBadGeneralRecover = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: generalRes.value.workspaceId,
    });
    expect(
      afterBadGeneralRecover.kind === 'registry' && afterBadGeneralRecover.record?.lifecycleState
    ).toBe('deleted');

    // A2(3): Valid personal reservation staged as personal MUST refuse lifecycleActivate when bindPersonalForUserId is omitted.
    const personalResC = await client.write(
      core,
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId: userC } }
    );
    await client.write(core, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot,
        workspaceId: personalResC.value.workspaceId,
        ownerUserId: userC,
        generation: 1,
        name: 'Personal',
        workspaceKind: 'personal',
      },
    });
    await expect(
      client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
        caller: CORE_CALLER,
        activate: {
          dataRoot,
          workspaceId: personalResC.value.workspaceId,
          generation: 1,
          expectedRegistryRevision: personalResC.value.registryRevision,
        },
      })
    ).rejects.toThrow();
    const boundC = await client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
      caller: CORE_CALLER,
      activate: {
        dataRoot,
        workspaceId: personalResC.value.workspaceId,
        generation: 1,
        expectedRegistryRevision: personalResC.value.registryRevision,
        bindPersonalForUserId: userC,
      },
    });
    expect(boundC.value.lifecycleState).toBe('active');

    // A2(4): Even if a corrupt active DB with kind='general' sat at an unbound personal slot,
    // personalWorkspaceReserve MUST refuse to bind users.personal_workspace_id or return it.
    const boundCGenPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', boundC.value.workspaceId),
      boundC.value.workspaceId,
      1
    );
    await client.withWorkspaceFreeze(boundC.value.workspaceId, async () => {
      const wsMut = new Database(boundCGenPath);
      try {
        wsMut.prepare('UPDATE control_workspaces SET record_json = ? WHERE id = ?').run(
          JSON.stringify(
            writeRetainedV1({
              id: boundC.value.workspaceId,
              kind: 'general',
              createdAt: nowIso,
              updatedAt: nowIso,
            })
          ),
          boundC.value.workspaceId
        );
      } finally {
        wsMut.close();
      }
      const coreClear = openCoreDb(dataRoot);
      try {
        coreClear.sqlite
          .prepare('UPDATE users SET personal_workspace_id = NULL WHERE id = ?')
          .run(userC);
      } finally {
        coreClear.sqlite.close();
      }
    });
    await expect(
      client.write(core, workspaceStorageOperations.ops.personalWorkspaceReserve, {
        caller: CORE_CALLER,
        reserve: { dataRoot, userId: userC },
      })
    ).rejects.toThrow();
    const coreCheckUnbound = openCoreDb(dataRoot);
    try {
      const userCRow = coreCheckUnbound.sqlite
        .prepare('SELECT personal_workspace_id FROM users WHERE id = ?')
        .get(userC) as { personal_workspace_id: string | null };
      expect(userCRow.personal_workspace_id).toBeNull();
    } finally {
      coreCheckUnbound.sqlite.close();
    }

    // W4 guard: personal Workspace cannot be archived even through direct lifecycleArchiveCommit.
    await expect(
      client.withWorkspaceFreeze(boundC.value.workspaceId, () =>
        client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
          caller: adminCaller,
          modelRole: null,
          commit: {
            dataRoot,
            workspaceId: boundC.value.workspaceId,
            edgeId: 'W4',
            expectedRegistryRevision: boundC.value.registryRevision,
            requestId: randomUUID(),
          },
        })
      )
    ).rejects.toMatchObject({ code: 'quick_chat_not_shareable' });

    // W6 & W7 guards: Archived Workspace with delete_after=1 refuses unarchive (W6) and overwrite-restore (W7).
    const delMarkedWs = await createWorkspaceOffMain(dataRoot, {
      caller: adminCaller,
      name: 'DeleteMarkedTarget',
      requestId: randomUUID(),
    });
    const deletionRequest = randomUUID();
    const beforeArchive = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: delMarkedWs.id,
    });
    if (beforeArchive.kind !== 'registry' || !beforeArchive.record)
      throw Error('Missing deletion target');
    const { registryRevision, activeDbGeneration } = beforeArchive.record;
    await client.withWorkspaceFreeze(delMarkedWs.id, async () => {
      const begin = await client.write(
        core,
        workspaceStorageOperations.ops.lifecycleArchiveCommit,
        {
          caller: adminCaller,
          modelRole: null,
          commit: {
            workspaceId: delMarkedWs.id,
            requestId: deletionRequest,
            edgeId: 'W4',
            expectedRegistryRevision: registryRevision,
            deleteAfter: true,
          },
        }
      );
      const finish = await client.write(
        core,
        workspaceStorageOperations.ops.lifecycleArchiveForDeletion,
        {
          caller: adminCaller,
          commit: {
            workspaceId: delMarkedWs.id,
            requestId: deletionRequest,
            edgeId: 'W5',
            expectedRegistryRevision: begin.value.registryRevision,
            deleteAfter: true,
            evidence: {
              kind: 'drained',
              workspaceId: delMarkedWs.id,
              registryRevision: begin.value.registryRevision,
              generation: activeDbGeneration!,
              unfinishedWork: 0,
              unfinishedHosting: 0,
              databaseClosed: true,
            },
          },
        }
      );
      expect(finish.value.lifecycleState).toBe('archived');
    });
    const delMarkedReg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: delMarkedWs.id,
    });
    expect(delMarkedReg.kind === 'registry' && delMarkedReg.record?.deleteAfter).toBe(true);
    const delMarkedRev =
      delMarkedReg.kind === 'registry' ? delMarkedReg.record!.registryRevision : 0;
    await expect(
      unarchiveWorkspaceOffMain(dataRoot, {
        requestId: randomUUID(),
        caller: adminCaller,
        workspaceId: delMarkedWs.id,
      })
    ).rejects.toThrow();
    const delMarkedBackupId = allocateEntityId('wsbak');
    const delMarkedBackup = await captureWorkspaceBackupOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId: delMarkedWs.id,
      backupId: delMarkedBackupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    const delMarkedW7ReqId = randomUUID();
    const delMarkedW7Command = {
      workspaceId: delMarkedWs.id,
      backupId: delMarkedBackupId,
      acknowledgeLostSafety: true as const,
    };
    const delMarkedPreservationId = allocateEntityId('wsbak');
    const delMarkedActor = seedRestoreActor(dataRoot, adminCaller);
    await client.withWorkspaceFreeze(delMarkedWs.id, async (withinFreeze) => {
      const delMarkedPreservation = await captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId: delMarkedWs.id,
        backupId: delMarkedPreservationId,
        purpose: 'preservation',
        requestBinding: {
          command: 'workspace.backup-restore',
          requestId: delMarkedW7ReqId,
          actorId: adminCaller.userId,
          inputHash: sha256CanonicalJson(delMarkedW7Command),
        },
        withinFreeze,
      });
      const serverPolicy = await admittedServerPolicyWithHead(dataRoot);
      expect(serverPolicy.headRevisionId).not.toBeNull();
      await expect(
        client.write(core, workspaceStorageOperations.ops.restoreStartCommit, {
          caller: adminCaller,
          actor: delMarkedActor,
          start: {
            ...delMarkedW7Command,
            dataRoot,
            expectedRegistryRevision: delMarkedRev,
            requestId: delMarkedW7ReqId,
            sourceManifestDigest: delMarkedBackup.capture!.manifestDigest,
            preservationBackupId: delMarkedPreservationId,
            preservationManifestDigest: delMarkedPreservation.capture!.manifestDigest,
            expectedServerPolicyHeadRevisionId: serverPolicy.headRevisionId!,
            serverPolicyNarrowingDigest: workspaceRestoreServerPolicyNarrowingDigest(
              { finite: [], writes: [] },
              { removed: [], blocked: [] }
            ),
          },
        })
      ).rejects.toThrow(LifecycleGateError);
    });

    // W5 guard: forged unfinishedWork: 0 cannot commit W5 while a real Turn is running.
    const forgedArchiveId = randomUUID();
    const forgedWs = await createWorkspaceOffMain(dataRoot, {
      caller: adminCaller,
      name: 'ForgedDrainTarget',
      requestId: randomUUID(),
    });
    const forgedHistory = workspaceHistory(dataRoot, forgedWs.id, CORE_CALLER);
    const forgedThreadId = allocateEntityId('th');
    await createThread(forgedHistory, {
      id: forgedThreadId,
      owner: { kind: 'workspace', workspaceId: forgedWs.id },
      name: 'Running',
      preview: 'Running',
      visibility: 'workspace',
      status: 'active',
      entryPath: 'conversation',
      createdAt: nowIso,
      updatedAt: nowIso,
    } as never);
    const forgedTurnId = allocateEntityId('tu');
    await createTurn(forgedHistory, {
      turn: {
        id: forgedTurnId,
        threadId: forgedThreadId,
        owner: { kind: 'workspace', workspaceId: forgedWs.id },
        triggerActor: { kind: 'user', id: adminId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Running',
      start: true,
    });
    const forgedReg1 = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: forgedWs.id,
    });
    const forgedRev1 = forgedReg1.kind === 'registry' ? forgedReg1.record!.registryRevision : 0;
    const forgedPreview = await previewCascadeImpact(
      dataRoot,
      { workspaceId: forgedWs.id, action: 'workspace.archive' },
      adminCaller
    );
    const forgedW4 = await client.withWorkspaceFreeze(forgedWs.id, () =>
      client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
        caller: adminCaller,
        modelRole: null,
        confirmCascadeDigest: forgedPreview.confirmationDigest,
        commit: {
          dataRoot,
          workspaceId: forgedWs.id,
          edgeId: 'W4',
          expectedRegistryRevision: forgedRev1,
          requestId: forgedArchiveId,
        },
      })
    );
    await expect(
      client.withWorkspaceFreeze(forgedWs.id, () =>
        client.write(core, workspaceStorageOperations.ops.lifecycleArchiveFinish, {
          caller: adminCaller,
          commit: {
            dataRoot,
            workspaceId: forgedWs.id,
            edgeId: 'W5',
            expectedRegistryRevision: forgedW4.value.registryRevision,
            requestId: forgedArchiveId,
            evidence: {
              kind: 'drained',
              workspaceId: forgedWs.id,
              registryRevision: forgedW4.value.registryRevision,
              generation: 1,
              unfinishedWork: 0,
              unfinishedHosting: 0,
              databaseClosed: true,
            },
          },
        })
      )
    ).rejects.toThrow(LifecycleGateError);
  });

  it('refuses ownership transfer for a member removed only in the WAL without changing the owner', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    seedServerPolicy(dataRoot);
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    seedUser(ownerId, 'owner-wal@example.invalid');
    seedUser(memberId, 'member-wal@example.invalid');
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: true,
    };

    const ws = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      name: 'WalTransfer',
      requestId: randomUUID(),
    });
    const client = getCoreStorageClient(dataRoot);
    const wsTarget = await workspaceTarget(dataRoot, ws.id, { access: 'write' });
    const invId = allocateEntityId('inv');
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationCreate, {
      caller: ownerCaller,
      create: {
        workspaceId: ws.id,
        invitationId: invId,
        requestId: randomUUID(),
        inviteeUserId: memberId,
        inviteeActive: true,
        codeDigest: null,
        expiresAt: null,
      },
    });
    await client.write(wsTarget, workspaceStorageOperations.ops.invitationAccept, {
      caller: { kind: 'user', userId: memberId, isDeploymentAdministrator: false },
      transition: {
        workspaceId: ws.id,
        invitationId: invId,
        requestId: randomUUID(),
        expectedRevision: 1,
      },
    });
    const regBefore = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    const expectedRegistryRevision =
      regBefore.kind === 'registry' ? regBefore.record!.registryRevision : 0;
    await shutdownAllCoreStorageClients({ drain: true });

    // Commit member removal only into the WAL while the main file still holds 'active'.
    const wsPath = workspaceGenerationPath(join(dataRoot, 'workspaces', ws.id), ws.id, 1);
    const walPath = `${wsPath}-wal`;
    let mainBytes!: Buffer;
    let walBytes!: Buffer;
    const db = new Database(wsPath, { fileMustExist: true });
    try {
      expect(db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
      db.pragma('wal_autocheckpoint = 0');
      db.prepare(
        `UPDATE workspace_members SET status = 'removed', removed_at = ?, revision = revision + 1 WHERE workspace_id = ? AND user_id = ?`
      ).run('2026-12-29T00:00:00.000Z', ws.id, memberId); // write-time-exception: commit member removal only into WAL for S1 ownership-transfer control
      mainBytes = readFileSync(wsPath);
      walBytes = readFileSync(walPath);
    } finally {
      controlStoreFor(db).closeClean();
    }
    expect(walBytes.length).toBeGreaterThan(32);
    writeFileSync(wsPath, mainBytes);
    writeFileSync(walPath, walBytes);

    await expect(
      transferWorkspaceOwnershipOffMain(dataRoot, {
        caller: ownerCaller,
        workspaceId: ws.id,
        targetUserId: memberId,
        requestId: randomUUID(),
        expectedRegistryRevision,
      })
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    const regAfter = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: ws.id,
    });
    expect(regAfter.kind === 'registry' ? regAfter.record?.ownerUserId : null).toBe(ownerId);
  });

  it('refuses an in-root database symlink at admission without altering target bytes', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    seedServerPolicy(dataRoot);
    const ownerId = allocateEntityId('usr');
    seedUser(ownerId, 'owner-link@example.invalid');
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: true,
    };

    const linkedWs = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      name: 'LinkedDb',
      requestId: randomUUID(),
    });
    await shutdownAllCoreStorageClients({ drain: true });
    const linkedPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', linkedWs.id),
      linkedWs.id,
      1
    );
    const targetPath = `${linkedPath}.target`;
    renameSync(linkedPath, targetPath);
    symlinkSync(targetPath, linkedPath);
    const targetBefore = readFileSync(targetPath);
    try {
      expect(lstatSync(linkedPath).isSymbolicLink()).toBe(true);
      await expect(
        getCoreStorageClient(dataRoot).openDb(
          await workspaceTarget(dataRoot, linkedWs.id, { access: 'read' })
        )
      ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
      expect(readFileSync(targetPath).equals(targetBefore)).toBe(true);
    } finally {
      unlinkSync(linkedPath);
      renameSync(targetPath, linkedPath);
    }
  });

  it('keeps the live Core lifecycle row active through repeated Core checkpoints and returns undefined on a live projection miss without opening Core', async () => {
    const { dataRoot, seedUser } = createTestRoot();
    seedServerPolicy(dataRoot);
    const ownerId = allocateEntityId('usr');
    seedUser(ownerId, 'checkpoint-s3@example.invalid');
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: true,
    };

    const created = await createWorkspaceOffMain(dataRoot, {
      caller: ownerCaller,
      name: 'CheckpointTarget',
      requestId: randomUUID(),
    });
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    expect(readWorkspaceLifecycleAtRoot(dataRoot, created.id)).toMatchObject({
      state: 'active',
      generation: 1,
    });

    // Observe the live Core lifecycle row (active generation) through repeated successful Core checkpoints.
    for (let i = 0; i < 20; i += 1) {
      const [checkpointed, reg] = await Promise.all([
        client.checkpoint(core),
        readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId: created.id }),
      ]);
      expect(checkpointed).toBe(true);
      expect(reg).toMatchObject({
        kind: 'registry',
        record: { lifecycleState: 'active', activeDbGeneration: 1 },
      });
      expect(readWorkspaceLifecycleAtRoot(dataRoot, created.id)).toMatchObject({
        state: 'active',
        generation: 1,
      });
    }

    // Live projection miss before shutdown must answer undefined (unknown) without opening Core.
    invalidateWorkspaceLifecycleProjection(dataRoot, created.id);
    expect(readWorkspaceLifecycleAtRoot(dataRoot, created.id)).toBeUndefined();

    // Stopped no-sidecar control: clean shutdown leaves no sidecars and a projection miss creates none.
    await shutdownAllCoreStorageClients({ drain: true });
    const corePath = coreDbPath(dataRoot);
    const coreBefore = readFileSync(corePath);
    expect(existsSync(`${corePath}-wal`)).toBe(false);
    expect(existsSync(`${corePath}-shm`)).toBe(false);

    invalidateWorkspaceLifecycleProjection(dataRoot, created.id);
    expect(readWorkspaceLifecycleAtRoot(dataRoot, created.id)).toBeUndefined();
    expect(readFileSync(corePath).equals(coreBefore)).toBe(true);
    expect(existsSync(`${corePath}-wal`)).toBe(false);
    expect(existsSync(`${corePath}-shm`)).toBe(false);
    await expect(shutdownAllCoreStorageClients({ drain: true })).resolves.toBeUndefined();
  });
});
