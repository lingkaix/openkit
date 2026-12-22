import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { allocateEntityId, deriveEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactAuthorityError } from './artifact-authority.js';
import { commitArtifactVersionCommand, importArtifactFile } from './artifact-file-commands.js';
import { OperationError } from './operation-error.js';
import { recordWorkspaceApplyPlan } from './runtime/workspace-apply-plans.js';
import { decideWorkspaceSyncReview } from './runtime/workspace-review-application.js';
import { createWorkspaceSyncOperationImplementations } from './runtime/workspace-sync-operations.js';
import { readArtifactVersionRecord } from './storage/artifacts/artifact-version-records.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { artifactFilePayloadPath } from './storage/artifacts/file-records.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './storage/core-write-entry.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { workspaceTarget } from './storage/workspace-target.js';
import { filesSyncStorageOperations } from './storage-operations/files.js';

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

  const coreDb = openCoreDb(dataRoot, { freshInitialization: true });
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

describe('Files sync and artifact off-Main storage operations', () => {
  it('records and reads apply plans off-Main and denies unauthorized callers', async () => {
    const { dataRoot, workspaceId, ownerId, outsiderId, now } = createFilesFixture();
    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };
    const outsiderCaller = {
      kind: 'user' as const,
      userId: outsiderId,
      isDeploymentAdministrator: false,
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

  it('imports immutable Artifact v1, replays idempotently, commits monotonic v2 without mutating v1, and denies outsiders', async () => {
    const { dataRoot, workspaceId, ownerId, outsiderId, threadId } = createFilesFixture();
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    const v1Bytes = Buffer.from('immutable version one\n', 'utf8');
    const v1Digest = `sha256:${createHash('sha256').update(v1Bytes).digest('hex')}`;
    const importRequestId = '22222222-2222-4222-8222-222222222222';
    const ownerContext = {
      actorRef: { kind: 'user' as const, id: ownerId },
      requestId: importRequestId,
    };
    const outsiderContext = {
      actorRef: { kind: 'user' as const, id: outsiderId },
      requestId: '33333333-3333-4333-8333-333333333333',
    };

    await expect(
      importArtifactFile({
        dataRoot,
        admission,
        metadata: {
          workspaceId,
          requestId: outsiderContext.requestId,
          title: 'Outsider Import',
          mediaType: 'text/plain',
          contentDigest: v1Digest,
          byteLength: v1Bytes.length,
        },
        context: outsiderContext,
        source: Readable.from([v1Bytes]),
        assertAuthorized: () => {},
      })
    ).rejects.toMatchObject({ status: 403 });

    const imported = await importArtifactFile({
      dataRoot,
      admission,
      metadata: {
        workspaceId,
        requestId: importRequestId,
        title: 'Immutable Spec',
        mediaType: 'text/plain',
        contentDigest: v1Digest,
        byteLength: v1Bytes.length,
      },
      context: ownerContext,
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });
    expect(imported.artifactVersion).toBe(1);

    const replayedImport = await importArtifactFile({
      dataRoot,
      admission,
      metadata: {
        workspaceId,
        requestId: importRequestId,
        title: 'Immutable Spec',
        mediaType: 'text/plain',
        contentDigest: v1Digest,
        byteLength: v1Bytes.length,
      },
      context: ownerContext,
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });
    expect(replayedImport).toEqual(imported);

    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
    const v1Record = readArtifactVersionRecord(workspaceRoot, imported.artifactId, 1);
    expect(v1Record.artifact.contentDigest).toBe(v1Digest);
    expect(v1Record.artifact.content.format).toBe('file');
    const v1StoredPath = artifactFilePayloadPath(workspaceRoot, imported.artifactId, 1);
    expect(readFileSync(v1StoredPath, 'utf8')).toBe('immutable version one\n');

    const v2Body = '# Version two\n\nUpdated body.\n';
    const commitRequestId = '44444444-4444-4444-8444-444444444444';
    const committedV2 = await commitArtifactVersionCommand({
      command: 'artifact.version-commit',
      dataRoot,
      metadata: {
        workspaceId,
        threadId,
        artifactId: imported.artifactId,
        requestId: commitRequestId,
        expectedArtifactVersion: 1,
        title: 'Immutable Spec v2',
        summary: 'Second immutable version',
        content: { format: 'markdown', body: v2Body },
      },
      context: { actorRef: { kind: 'user', id: ownerId }, requestId: commitRequestId },
      assertAuthorized: () => {},
    });
    expect(committedV2.artifact.version).toBe(2);
    expect(committedV2.version.artifactVersion).toBe(2);
    expect(readFileSync(v1StoredPath, 'utf8')).toBe('immutable version one\n');

    const replayedV2 = await commitArtifactVersionCommand({
      command: 'artifact.version-commit',
      dataRoot,
      metadata: {
        workspaceId,
        threadId,
        artifactId: imported.artifactId,
        requestId: commitRequestId,
        expectedArtifactVersion: 1,
        title: 'Immutable Spec v2',
        summary: 'Second immutable version',
        content: { format: 'markdown', body: v2Body },
      },
      context: { actorRef: { kind: 'user', id: ownerId }, requestId: commitRequestId },
      assertAuthorized: () => {},
    });
    expect(replayedV2.artifact.version).toBe(2);

    let staleError: unknown;
    try {
      await commitArtifactVersionCommand({
        command: 'artifact.version-commit',
        dataRoot,
        metadata: {
          workspaceId,
          threadId,
          artifactId: imported.artifactId,
          requestId: '55555555-5555-4555-8555-555555555555',
          expectedArtifactVersion: 1,
          title: 'Stale write',
          summary: 'Should conflict',
          content: { format: 'markdown', body: 'stale' },
        },
        context: {
          actorRef: { kind: 'user', id: ownerId },
          requestId: '55555555-5555-4555-8555-555555555555',
        },
        assertAuthorized: () => {},
      });
    } catch (error) {
      staleError = error;
    }
    expect(staleError).toBeInstanceOf(OperationError);
    expect((staleError as OperationError).status).toBe(409);

    // B1: Artifact version commit records backing Turn and artifact-reference Item, and refuses a nonexistent Thread.
    const wsCheck = openWorkspaceDb(dataRoot, workspaceId);
    try {
      const turnRow = wsCheck.sqlite
        .prepare('SELECT id, status FROM control_turns WHERE id = ?')
        .get(committedV2.version.turnId) as { id: string; status: string } | undefined;
      expect(turnRow).toEqual({ id: committedV2.version.turnId, status: 'Completed' });
      const itemRow = wsCheck.sqlite
        .prepare(
          "SELECT kind, turn_id FROM control_product_entries WHERE kind = 'item' AND turn_id = ?"
        )
        .get(committedV2.version.turnId) as { kind: string; turn_id: string } | undefined;
      expect(itemRow).toEqual({ kind: 'item', turn_id: committedV2.version.turnId });
    } finally {
      wsCheck.sqlite.close();
    }

    const missingThreadId = allocateEntityId('th');
    await expect(
      commitArtifactVersionCommand({
        command: 'artifact.version-commit',
        dataRoot,
        metadata: {
          workspaceId,
          threadId: missingThreadId,
          artifactId: imported.artifactId,
          requestId: '66666666-6666-4666-8666-666666666666',
          expectedArtifactVersion: 2,
          title: 'Unbacked Thread',
          summary: 'Must refuse',
          content: { format: 'markdown', body: 'no thread' },
        },
        context: {
          actorRef: { kind: 'user', id: ownerId },
          requestId: '66666666-6666-4666-8666-666666666666',
        },
        assertAuthorized: () => {},
      })
    ).rejects.toMatchObject({ status: 404 });

    // A1: Replay of v1 after v2 succeeds without rolling back artifact.json from v2 to v1.
    const headPath = join(workspaceRoot, 'artifacts', imported.artifactId, 'artifact.json');
    const headBeforeV1Replay = JSON.parse(readFileSync(headPath, 'utf8')) as { version: number };
    expect(headBeforeV1Replay.version).toBe(2);
    const replayedV1AfterV2 = await importArtifactFile({
      dataRoot,
      admission,
      metadata: {
        workspaceId,
        requestId: importRequestId,
        title: 'Immutable Spec',
        mediaType: 'text/plain',
        contentDigest: v1Digest,
        byteLength: v1Bytes.length,
      },
      context: ownerContext,
      source: Readable.from([v1Bytes]),
      assertAuthorized: () => {},
    });
    expect(replayedV1AfterV2).toEqual(imported);
    expect((JSON.parse(readFileSync(headPath, 'utf8')) as { version: number }).version).toBe(2);
  });

  it('refuses Artifact replay when artifact.json head publication failed (A1)', async () => {
    const { dataRoot, workspaceId, ownerId, threadId } = createFilesFixture();
    const admission = new FileStorageAdmission(dataRoot, () => 0n);
    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);

    // Case 1: Import head publication fails (obstructed artifact.json path); exact replay must fail closed.
    const failedImportRequestId = '77777777-7777-4777-8777-777777777777';
    const ownerActorRef = { kind: 'user' as const, id: ownerId };
    const failedArtifactId = deriveEntityId('ar', [
      ownerActorRef,
      workspaceId,
      'artifact.import',
      failedImportRequestId,
    ]);
    const obstructedHead = join(workspaceRoot, 'artifacts', failedArtifactId, 'artifact.json');
    mkdirSync(obstructedHead, { recursive: true });
    const bytes = Buffer.from('import head failure test\n', 'utf8');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

    await expect(
      importArtifactFile({
        dataRoot,
        admission,
        metadata: {
          workspaceId,
          requestId: failedImportRequestId,
          title: 'Failed Head Import',
          mediaType: 'text/plain',
          contentDigest: digest,
          byteLength: bytes.length,
        },
        context: { actorRef: ownerActorRef, requestId: failedImportRequestId },
        source: Readable.from([bytes]),
        assertAuthorized: () => {},
      })
    ).rejects.toThrow();

    rmSync(obstructedHead, { recursive: true, force: true });
    await expect(
      importArtifactFile({
        dataRoot,
        admission,
        metadata: {
          workspaceId,
          requestId: failedImportRequestId,
          title: 'Failed Head Import',
          mediaType: 'text/plain',
          contentDigest: digest,
          byteLength: bytes.length,
        },
        context: { actorRef: ownerActorRef, requestId: failedImportRequestId },
        source: Readable.from([bytes]),
        assertAuthorized: () => {},
      })
    ).rejects.toBeInstanceOf(ArtifactAuthorityError);

    // Case 2: v2 committed in SQLite and versions/2 written, but artifact.json still points to v1; replay must fail closed.
    const okImportReq = '88888888-8888-4888-8888-888888888888';
    const okImport = await importArtifactFile({
      dataRoot,
      admission,
      metadata: {
        workspaceId,
        requestId: okImportReq,
        title: 'Healthy Import',
        mediaType: 'text/plain',
        contentDigest: digest,
        byteLength: bytes.length,
      },
      context: { actorRef: ownerActorRef, requestId: okImportReq },
      source: Readable.from([bytes]),
      assertAuthorized: () => {},
    });
    const okHeadPath = join(workspaceRoot, 'artifacts', okImport.artifactId, 'artifact.json');
    const v1HeadSnapshot = readFileSync(okHeadPath, 'utf8');
    const v2Req = '99999999-9999-4999-8999-999999999999';
    await commitArtifactVersionCommand({
      command: 'artifact.version-commit',
      dataRoot,
      metadata: {
        workspaceId,
        threadId,
        artifactId: okImport.artifactId,
        requestId: v2Req,
        expectedArtifactVersion: 1,
        title: 'Healthy v2',
        summary: null,
        content: { format: 'markdown', body: 'version two body' },
      },
      context: { actorRef: ownerActorRef, requestId: v2Req },
      assertAuthorized: () => {},
    });
    // Simulate failed rename to artifact.json leaving v1 head on disk while SQLite + versions/2 hold v2.
    writeFileSync(okHeadPath, v1HeadSnapshot, 'utf8');
    await expect(
      commitArtifactVersionCommand({
        command: 'artifact.version-commit',
        dataRoot,
        metadata: {
          workspaceId,
          threadId,
          artifactId: okImport.artifactId,
          requestId: v2Req,
          expectedArtifactVersion: 1,
          title: 'Healthy v2',
          summary: null,
          content: { format: 'markdown', body: 'version two body' },
        },
        context: { actorRef: ownerActorRef, requestId: v2Req },
        assertAuthorized: () => {},
      })
    ).rejects.toBeInstanceOf(ArtifactAuthorityError);
  });

  it('decides staged Workspace sync reviews off-Main while enforcing the person caller (A3, B2)', async () => {
    const { dataRoot, workspaceId, ownerId, outsiderId, now } = createFilesFixture();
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
            evidenceRefs: [],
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
    };
    const outsiderCaller = {
      kind: 'user' as const,
      userId: outsiderId,
      isDeploymentAdministrator: false,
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
        requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      } as never
    );
    expect(rejected.review.status).toBe('rejected');
    expect(rejected.workspaceApplyResult).toBeNull();
  });
});
