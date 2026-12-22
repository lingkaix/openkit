import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { commitArtifactVersionCommand, importArtifactFile } from './artifact-file-commands.js';
import { OperationError } from './operation-error.js';
import { recordWorkspaceApplyPlan } from './runtime/workspace-apply-plans.js';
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
            title: 'Artifact thread',
            status: 'active',
            visibility: 'shared',
            privateOwnerUserId: null,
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
  });
});
