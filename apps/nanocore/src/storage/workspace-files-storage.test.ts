import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import { recordWorkspaceApplyPlan } from '../files/workspace-apply-plans.js';
import {
  countTurnCollectedFilesInTx,
  createWorkspaceSyncVisibilityFilter,
} from '../files/workspace-candidate-diff.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
} from '../files/workspace-materialization-records.js';
import { decideWorkspaceSyncReview } from '../files/workspace-review-application.js';
import { createWorkspaceSyncOperationImplementations } from '../files/workspace-sync-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { StorageReadTx } from './core-write-operation-table.js';
import { openWorkspaceDb } from './db.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

async function createFilesFixture() {
  const ownerId = allocateEntityId('usr');
  const memberId = allocateEntityId('usr');
  const outsiderId = allocateEntityId('usr');
  const fixture = createStorageFixture([ownerId, memberId]);
  fixtures.push(fixture);
  seedFixtureUsers(fixture);
  fixture.workspace.close();
  fixture.core.close();
  const { dataRoot, workspaceId } = fixture;
  const threadId = allocateEntityId('th');
  const now = '2026-12-22T08:30:00.000Z';

  await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
    id: threadId,
    owner: { kind: 'workspace', workspaceId },
    name: 'Artifact thread',
    preview: 'Artifact thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: now,
    updatedAt: now,
  });

  return { dataRoot, workspaceId, ownerId, memberId, outsiderId, threadId, now };
}

describe('Files sync storage operations', () => {
  it('records and reads apply plans off-Main and denies unauthorized callers', async () => {
    const { dataRoot, workspaceId, ownerId, outsiderId, threadId, now } =
      await createFilesFixture();
    const wsDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      wsDb.sqlite
        .prepare(
          `INSERT INTO workspace_change_sets (
             change_set_id, workspace_id, input_snapshot_id, materialization_record_id,
             resource_id, strategy, payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, 'wis_01', 'wmr_01', 'res_fs_01', 'filesystem', ?, ?, ?, 1)`
        )
        .run(
          'wcs_change_01',
          workspaceId,
          JSON.stringify({
            id: 'wcs_change_01',
            workspaceId,
            inputSnapshotId: 'wis_01',
            materializationRecordId: 'wmr_01',
            resourceId: 'res_fs_01',
            strategy: 'filesystem',
            base: { commit: null, contentDigest: `sha256:${'0'.repeat(64)}` },
            head: { commit: null, contentDigest: `sha256:${'1'.repeat(64)}` },
            changedPaths: [{ path: 'README.md', status: 'modified', binary: false }],
            patch: null,
            bundle: null,
            artifactIds: [],
            evidenceRefs: [{ kind: 'thread', ref: threadId }],
            redaction: { status: 'no-sensitive-content-found', notes: [] },
            createdAt: now,
          }),
          now,
          now
        );
    } finally {
      wsDb.sqlite.close();
    }
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const outsiderCaller = {
      kind: 'user' as const,
      userId: outsiderId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };

    const plan = {
      id: 'wsp_apply_plan_01',
      workspaceId,
      reviewId: 'wsr_review_01',
      changeSetId: 'wcs_change_01',
      strategy: 'filesystem' as const,
      approvalState: 'approved' as const,
      plannedWrites: ['README.md'],
      baselineChecks: [],
      pathConflicts: [],
      binaryRisks: [],
      permissionChanges: [],
      policyChecks: [],
      createdAt: now,
    };

    const recorded = await recordWorkspaceApplyPlan(
      { dataRoot, workspaceId },
      plan,
      undefined,
      ownerCaller
    );
    expect(recorded.id).toBe(plan.id);

    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    const listed = (await getCoreStorageClient(dataRoot).read(
      target,
      filesSyncStorageOperations.ops.syncList,
      { workspaceId, caller: ownerCaller, query: { kind: 'apply-plans' } }
    )) as readonly { id: string }[];
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(plan.id);

    await expect(
      getCoreStorageClient(dataRoot).read(target, filesSyncStorageOperations.ops.syncList, {
        workspaceId,
        caller: outsiderCaller,
        query: { kind: 'apply-plans' },
      })
    ).rejects.toThrow();
  });

  it('decides staged Workspace sync reviews off-Main while enforcing the person caller (A3, B2)', async () => {
    const { dataRoot, workspaceId, ownerId, outsiderId, threadId, now } =
      await createFilesFixture();
    const reviewId = 'wsr_review_off_main_01';
    const changeSetId = 'wcs_change_off_main_01';
    const artifactId = allocateEntityId('ar');

    // Seed one staged review and change set in the Workspace fixture.
    const wsDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      wsDb.sqlite
        .prepare(
          `INSERT INTO workspace_change_sets (
             change_set_id, workspace_id, input_snapshot_id, materialization_record_id,
             resource_id, strategy, payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, 'filesystem', ?, ?, ?, 1)`
        )
        .run(
          changeSetId,
          workspaceId,
          'wis_input_01',
          'wmr_mat_01',
          'res_fs_01',
          JSON.stringify({
            id: changeSetId,
            workspaceId,
            inputSnapshotId: 'wis_input_01',
            materializationRecordId: 'wmr_mat_01',
            resourceId: 'res_fs_01',
            strategy: 'filesystem',
            base: {
              commit: null,
              contentDigest:
                'sha256:0000000000000000000000000000000000000000000000000000000000000000',
            },
            head: {
              commit: null,
              contentDigest:
                'sha256:1111111111111111111111111111111111111111111111111111111111111111',
            },
            changedPaths: [{ path: 'README.md', status: 'modified', binary: false }],
            patch: null,
            bundle: null,
            artifactIds: [artifactId],
            evidenceRefs: [{ kind: 'thread', ref: threadId }],
            redaction: { status: 'no-sensitive-content-found', notes: [] },
            createdAt: now,
          }),
          now,
          now
        );
      wsDb.sqlite
        .prepare(
          `INSERT INTO staged_workspace_reviews (
             review_id, workspace_id, change_set_id, artifact_id, status, payload_json, patch_payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?, ?, 1)`
        )
        .run(
          reviewId,
          workspaceId,
          changeSetId,
          artifactId,
          JSON.stringify({
            id: reviewId,
            changeSetId,
            workspaceId,
            status: 'pending',
            staging: {
              strategy: 'filesystem_staging',
              ref: 'stage-ref-01',
              branch: null,
            },
            diffSummary: {
              filesChanged: 1,
              additions: 2,
              deletions: 0,
            },
            riskSummary: 'Low risk documentation update',
            validation: [],
            actionCenterRowId: 'acr_review_01',
            createdAt: now,
            updatedAt: now,
          }),
          now,
          now
        );
    } finally {
      wsDb.sqlite.close();
    }

    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const outsiderCaller = {
      kind: 'user' as const,
      userId: outsiderId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };

    // Outsider is refused off-Main without opening a Main SQLite handle.
    await expect(
      decideWorkspaceSyncReview({
        authorityActor: { kind: 'user', id: outsiderId },
        caller: outsiderCaller,
        dataRoot,
        decidedAt: now,
        decision: 'rejected',
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        reviewId,
        workspaceId,
      })
    ).rejects.toMatchObject({ status: 403 });

    // Mismatched actor vs caller is refused by the deciding worker transaction (B2).
    await expect(
      decideWorkspaceSyncReview({
        authorityActor: { kind: 'user', id: outsiderId },
        caller: ownerCaller,
        dataRoot,
        decidedAt: now,
        decision: 'rejected',
        requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        reviewId,
        workspaceId,
      })
    ).rejects.toMatchObject({ status: 403 });

    // Active member rejects via the public sync.review-decide operation with zero repositoryWorkspaceDb / Main SQLite handle.
    const syncOps = createWorkspaceSyncOperationImplementations({
      coreDb: undefined,
      dataRoot,
    });
    const rejected = await syncOps['sync.review-decide'](
      {
        workspaceId,
        reviewId,
        decision: 'rejected',
        requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      },
      {
        kind: 'public',
        actor: {
          kind: 'session',
          userId: ownerId,
          displayName: 'Owner',
          email: 'owner@example.test',
          roles: ['member'],
          sessionId: allocateEntityId('auth'),
        },
        actorRef: { kind: 'user', id: ownerId },
        caller: ownerCaller,
        requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      } as never
    );
    expect(rejected.review.status).toBe('rejected');
    expect(rejected.workspaceApplyResult).toBeNull();
  });

  it('N6-B1: countTurnCollectedFilesInTx loads only the single nearest prior candidate diff, never older diffs', async () => {
    const { dataRoot, workspaceId, threadId, now } = await createFilesFixture();
    const wsDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      const base = { tree: 'a'.repeat(40), manifest: '1'.repeat(40) };
      const mkDiff = (files: readonly string[]) =>
        Buffer.from(
          files
            .map(
              (file, idx) =>
                `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${String(idx + 1).padStart(40, 'b')}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+hello ${file}\n`
            )
            .join(''),
          'utf8'
        );

      const turnIds: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const turnId = allocateEntityId('tu');
        turnIds.push(turnId);
        const files = Array.from({ length: i }, (_, idx) => `file-${idx + 1}.txt`);
        const diff = mkDiff(files);
        const identity = {
          workspaceId,
          storageRef: 'ws_storage_01',
          workSlot: 'slot_01',
          collectionId: `col_0${i}`,
          threadId,
          turnId,
          launchId: `lnch_0${i}`,
          sandboxId: `sbx_0${i}`,
          packageSnapshotId: `pkg_0${i}`,
          scopeDigest: `sha256:${'2'.repeat(64)}`,
        };
        const result = {
          outcome: 'candidate',
          acceptedBase: base,
          head: { tree: String(i).padStart(40, 'c'), manifest: '3'.repeat(40) },
          collectedAt: now,
        };
        wsDb.sqlite
          .prepare(
            `INSERT INTO workspace_snapshot_collections (
               workspace_id, storage_ref, work_slot, collection_id,
               schema_version, identity_json, result_json, candidate, is_link, change_set_id
             ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 1, NULL)`
          )
          .run(
            workspaceId,
            'ws_storage_01',
            'slot_01',
            `col_0${i}`,
            JSON.stringify(identity),
            JSON.stringify(result),
            diff
          );
      }

      let candidateBlobsLoaded = 0;
      const countingTx: StorageReadTx = {
        get: <T>(sql: string, ...params: unknown[]) => {
          const row = wsDb.sqlite.prepare(sql).get(...params) as T | undefined;
          if (
            row &&
            typeof row === 'object' &&
            'candidate' in row &&
            (row as { candidate?: unknown }).candidate != null
          ) {
            candidateBlobsLoaded += 1;
          }
          return row;
        },
        all: <T>(sql: string, ...params: unknown[]) => {
          const rows = wsDb.sqlite.prepare(sql).all(...params) as T[];
          for (const row of rows) {
            if (
              row &&
              typeof row === 'object' &&
              'candidate' in row &&
              (row as { candidate?: unknown }).candidate != null
            ) {
              candidateBlobsLoaded += 1;
            }
          }
          return rows;
        },
      };

      const latestTurnId = turnIds[4]!;
      const count = countTurnCollectedFilesInTx(
        countingTx,
        workspaceId,
        threadId,
        latestTurnId,
        () => true
      );
      expect(count).toBe(1);
      // 1 for the current Turn's candidate + at most 1 for the single nearest prior candidate = 2 total.
      expect(candidateBlobsLoaded).toBe(2);
    } finally {
      wsDb.sqlite.close();
    }
  });

  it('N6-B2: createWorkspaceSyncVisibilityFilter looks up Turns by exact id instead of scanning every Turn in the Workspace', async () => {
    const { dataRoot, workspaceId, ownerId, memberId, threadId, now } = await createFilesFixture();
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const privateThreadId = allocateEntityId('th');
    await createThread(history, {
      id: privateThreadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Private thread',
      preview: 'Private thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'private',
      privateOwnerUserId: memberId,
      createdAt: now,
      updatedAt: now,
    });
    const privateTurnId = allocateEntityId('tu');
    const targetTurnId = allocateEntityId('tu');
    for (const [turnId, turnThread] of [
      [privateTurnId, privateThreadId],
      [targetTurnId, threadId],
    ] as const) {
      await createTurn(history, {
        turn: {
          id: turnId,
          threadId: turnThread,
          owner: { kind: 'workspace', workspaceId },
          triggerActor: { kind: 'user', id: ownerId },
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Turn',
        start: true,
      });
    }
    await shutdownAllCoreStorageClients();
    const wsDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      const writeTx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      const pkgId = `aepsnap_${targetTurnId}_lnch_01`;
      const privatePkgId = `aepsnap_${privateTurnId}_lnch_02`;
      recordWorkspaceInputSnapshot(writeTx, {
        id: 'wis_pkg_only',
        workspaceId,
        resourceId: 'repo_main',
        resourceKind: 'git_repository',
        strategy: 'git',
        pathScope: [],
        writableRoots: [],
        ignoredPaths: [],
        generatedFiles: [],
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        backend: { kind: 'openshell', label: 'NanoHost Sandbox', capabilitySummary: [] },
        createdAt: now,
      });
      recordWorkspaceMaterializationRecord(writeTx, {
        id: 'wmr_pkg_only',
        inputSnapshotId: 'wis_pkg_only',
        workspaceId,
        backendKind: 'openshell',
        packageSnapshotId: pkgId,
        workerSessionId: 'sbx_01',
        strategy: 'git',
        materializedRootRef: 'work-slot://slot_1',
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        policyDigest: `sha256:${'0'.repeat(64)}`,
        readinessEvidence: [],
        createdAt: now,
      });
      recordWorkspaceMaterializationRecord(writeTx, {
        id: 'wmr_pkg_private',
        inputSnapshotId: 'wis_pkg_only',
        workspaceId,
        backendKind: 'openshell',
        packageSnapshotId: privatePkgId,
        workerSessionId: 'sbx_02',
        strategy: 'git',
        materializedRootRef: 'work-slot://slot_2',
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        policyDigest: `sha256:${'0'.repeat(64)}`,
        readinessEvidence: [],
        createdAt: now,
      });

      let fullControlTurnsScans = 0;
      const trackingTx: StorageReadTx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) => {
          if (sql.includes('FROM control_turns')) fullControlTurnsScans += 1;
          return wsDb.sqlite.prepare(sql).all(...params) as T[];
        },
      };

      const filter = createWorkspaceSyncVisibilityFilter(trackingTx, workspaceId, {
        kind: 'user',
        userId: ownerId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      });
      expect(filter.canReadMaterialization('wmr_pkg_only')).toBe(true);
      expect(filter.canReadMaterialization('wmr_pkg_private')).toBe(false);
      expect(fullControlTurnsScans).toBe(0);
    } finally {
      wsDb.sqlite.close();
    }
  });
});
