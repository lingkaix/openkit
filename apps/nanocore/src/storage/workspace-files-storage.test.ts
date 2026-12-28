import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { recordWorkspaceApplyPlan } from '../files/workspace-apply-plans.js';
import {
  countTurnCollectedFilesInTx,
  createWorkspaceSyncVisibilityFilter,
} from '../files/workspace-candidate-diff.js';
import { decideWorkspaceSyncReview } from '../files/workspace-review-application.js';
import { createWorkspaceSyncOperationImplementations } from '../files/workspace-sync-operations.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { StorageReadTx } from './core-write-operation-table.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const tempRoots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function createFilesFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-files-shared-'));
  tempRoots.push(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const ownerId = allocateEntityId('usr');
  const outsiderId = allocateEntityId('usr');
  const threadId = allocateEntityId('th');
  const now = '2026-12-22T08:30:00.000Z';

  const coreDb = openCoreDb(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  try {
    applyMigrations(coreDb);
    coreDb.sqlite
      .prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)')
      .run(ownerId, 'Owner', 'owner@example.test');
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_registry (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision, created_at, updated_at)
         VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
      )
      .run(workspaceId, ownerId, now, now);
  } finally {
    coreDb.sqlite.close();
  }

  const wsDb = openWorkspaceDb(dataRoot, workspaceId);
  try {
    applyScopedMigrations(wsDb);
    wsDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(workspaceId, ownerId, now, now, now);
    wsDb.sqlite
      .prepare(
        'INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)'
      )
      .run(
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: workspaceId,
            title: 'Files Workspace',
            createdAt: now,
            updatedAt: now,
          })
        )
      );
    wsDb.sqlite
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
         VALUES (?, ?, 'active', 1, 1, ?)`
      )
      .run(
        threadId,
        workspaceId,
        JSON.stringify(
          writeRetainedV1({
            id: threadId,
            owner: { kind: 'workspace', workspaceId },
            name: 'Artifact thread',
            preview: 'Artifact thread',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: now,
            updatedAt: now,
          })
        )
      );
  } finally {
    wsDb.sqlite.close();
  }

  return { dataRoot, workspaceId, ownerId, outsiderId, threadId, now };
}

describe('Files sync storage operations', () => {
  it('records and reads apply plans off-Main and denies unauthorized callers', async () => {
    const { dataRoot, workspaceId, ownerId, outsiderId, threadId, now } = createFilesFixture();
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
    const { dataRoot, workspaceId, ownerId, outsiderId, threadId, now } = createFilesFixture();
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

  it('N6-B1: countTurnCollectedFilesInTx loads only the single nearest prior candidate diff, never older diffs', () => {
    const { dataRoot, workspaceId, threadId, now } = createFilesFixture();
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

  it('N6-B2: createWorkspaceSyncVisibilityFilter looks up Turns by exact id instead of scanning every Turn in the Workspace', () => {
    const { dataRoot, workspaceId, ownerId, threadId, now } = createFilesFixture();
    const wsDb = openWorkspaceDb(dataRoot, workspaceId);
    try {
      const targetTurnId = allocateEntityId('tu');
      const turnList = [targetTurnId, allocateEntityId('tu'), allocateEntityId('tu')];
      for (let i = 0; i < turnList.length; i++) {
        const turnId = turnList[i]!;
        wsDb.sqlite
          .prepare(
            `INSERT INTO control_turns (id, thread_id, status, admission_order, schema_version, revision, record_json)
             VALUES (?, ?, 'Completed', ?, 1, 1, ?)`
          )
          .run(
            turnId,
            threadId,
            i + 1,
            JSON.stringify(
              writeRetainedV1({
                id: turnId,
                threadId,
                owner: { kind: 'workspace', workspaceId },
                triggerActor: { kind: 'user', id: ownerId },
                error: null,
                configVersion: null,
                createdAt: now,
                updatedAt: now,
                startedAt: now,
                completedAt: now,
                durationMs: 1,
              })
            )
          );
      }
      const pkgId = `aepsnap_${targetTurnId}_lnch_01`;
      wsDb.sqlite
        .prepare(
          `INSERT INTO workspace_input_snapshots (
             input_snapshot_id, workspace_id, resource_id, strategy,
             payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, 'repo_main', 'git', ?, ?, ?, 1)`
        )
        .run('wis_pkg_only', workspaceId, JSON.stringify({ id: 'wis_pkg_only' }), now, now);
      wsDb.sqlite
        .prepare(
          `INSERT INTO workspace_materialization_records (
             materialization_record_id, workspace_id, input_snapshot_id, package_snapshot_id,
             worker_session_id, strategy, payload_json, created_at, updated_at, schema_version
           ) VALUES (?, ?, 'wis_pkg_only', ?, 'sbx_01', 'git', ?, ?, ?, 1)`
        )
        .run(
          'wmr_pkg_only',
          workspaceId,
          pkgId,
          JSON.stringify({ id: 'wmr_pkg_only', readinessEvidence: [] }),
          now,
          now
        );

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
      expect(fullControlTurnsScans).toBe(0);
    } finally {
      wsDb.sqlite.close();
    }
  });
});
