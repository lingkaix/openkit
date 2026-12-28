// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { chmod, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyStagedFilesystemChanges,
  buildFilesystemWorkspaceChangeSet,
  createFilesystemSnapshotManifest,
  stageFilesystemWorkspaceChanges,
} from './filesystem-workspace-sync.js';

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function readRootStats(path: string) {
  const stats = await stat(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino, identity: `${stats.dev}:${stats.ino}` };
}

async function createStagedReview(name: string) {
  const targetRoot = createRoot(`openkit-remount-target-${name}-`);
  const workerRoot = createRoot(`openkit-remount-worker-${name}-`);
  const stagingRoot = createRoot(`openkit-remount-staging-${name}-`);
  const timestamp = '2026-12-28T03:00:00.000Z';

  await writeFile(join(targetRoot, 'notes.txt'), 'original content\n', 'utf8');
  await chmod(join(targetRoot, 'notes.txt'), 0o644);
  await writeFile(join(workerRoot, 'notes.txt'), 'updated by worker\n', 'utf8');
  await chmod(join(workerRoot, 'notes.txt'), 0o644);

  const before = await createFilesystemSnapshotManifest({
    createdAt: timestamp,
    resourceId: 'fs_default',
    rootPath: targetRoot,
    workspaceId: WORKSPACE_ID,
  });
  const after = await createFilesystemSnapshotManifest({
    createdAt: timestamp,
    resourceId: 'fs_default',
    rootPath: workerRoot,
    workspaceId: WORKSPACE_ID,
  });
  const changeSet = await buildFilesystemWorkspaceChangeSet({
    beforeRootPath: targetRoot,
    afterRootPath: workerRoot,
    after,
    before,
    changeSetId: `wcs_remount_${name}`,
    createdAt: timestamp,
    inputSnapshotId: `wis_remount_${name}`,
    materializationRecordId: `wmr_remount_${name}`,
  });
  await stageFilesystemWorkspaceChanges({ changeSet, sourceRoot: workerRoot, stagingRoot });
  const targetStats = await readRootStats(targetRoot);
  const stagingStats = await readRootStats(stagingRoot);

  return {
    before,
    changeSet,
    stagingRoot,
    targetRoot,
    targetStats,
    stagingStats,
    timestamp,
  };
}

function rollbackRootFor(stagingRoot: string, reviewId: string): string {
  return join(
    stagingRoot,
    `.openkit-workspace-rollback-${createHash('sha256')
      .update(`${WORKSPACE_ID}\0${reviewId}`)
      .digest('hex')}`
  );
}

describe('filesystem review root identity and remount comparison matrix (W-4 76046734)', () => {
  it('applies staged changes cleanly when both staging and target roots keep their recorded dev:ino identity', async () => {
    const fixture = await createStagedReview('unchanged');
    const result = await applyStagedFilesystemChanges({
      appliedAt: fixture.timestamp,
      before: fixture.before,
      changeSet: fixture.changeSet,
      persistResult: () => {},
      reviewId: 'swr_remount_unchanged',
      stagingRoot: fixture.stagingRoot,
      stagingRootIdentity: fixture.stagingStats.identity,
      targetRoot: fixture.targetRoot,
      targetRootIdentity: fixture.targetStats.identity,
      workspaceId: WORKSPACE_ID,
    });

    expect(result.status).toBe('applied');
    expect(readFileSync(join(fixture.targetRoot, 'notes.txt'), 'utf8')).toBe('updated by worker\n');
  });

  it('refuses a controlled device-only mismatch (same inode, different device) without modifying the target', async () => {
    const fixture = await createStagedReview('dev-mismatch');
    const differentDeviceIdentity = `${fixture.targetStats.dev + 1n}:${fixture.targetStats.ino}`;

    await expect(
      applyStagedFilesystemChanges({
        appliedAt: fixture.timestamp,
        before: fixture.before,
        changeSet: fixture.changeSet,
        persistResult: () => {},
        reviewId: 'swr_remount_dev_mismatch',
        stagingRoot: fixture.stagingRoot,
        stagingRootIdentity: fixture.stagingStats.identity,
        targetRoot: fixture.targetRoot,
        targetRootIdentity: differentDeviceIdentity,
        workspaceId: WORKSPACE_ID,
      })
    ).rejects.toMatchObject({
      code: 'workspace_sync_review_failed',
      status: 404,
      message: 'Filesystem workspace root identity changed after review staging.',
    });

    expect(readFileSync(join(fixture.targetRoot, 'notes.txt'), 'utf8')).toBe('original content\n');
  });

  it('refuses a replaced directory at the same path even when its contents and permissions are identical', async () => {
    const fixture = await createStagedReview('replaced-identical');
    const displaced = `${fixture.targetRoot}-displaced`;
    tempRoots.push(displaced);

    // Move the original directory aside and create a brand-new directory with byte-identical files.
    renameSync(fixture.targetRoot, displaced);
    await mkdir(fixture.targetRoot, { mode: 0o700 });
    await writeFile(join(fixture.targetRoot, 'notes.txt'), 'original content\n', 'utf8');
    await chmod(join(fixture.targetRoot, 'notes.txt'), 0o644);

    const replacedStats = await readRootStats(fixture.targetRoot);
    expect(replacedStats.ino).not.toBe(fixture.targetStats.ino);

    await expect(
      applyStagedFilesystemChanges({
        appliedAt: fixture.timestamp,
        before: fixture.before,
        changeSet: fixture.changeSet,
        persistResult: () => {},
        reviewId: 'swr_remount_replaced',
        stagingRoot: fixture.stagingRoot,
        stagingRootIdentity: fixture.stagingStats.identity,
        targetRoot: fixture.targetRoot,
        targetRootIdentity: fixture.targetStats.identity,
        workspaceId: WORKSPACE_ID,
      })
    ).rejects.toMatchObject({
      code: 'workspace_sync_review_failed',
      status: 404,
      message: 'Filesystem workspace root identity changed after review staging.',
    });

    // Neither the replaced directory nor the displaced original directory was mutated.
    expect(readFileSync(join(fixture.targetRoot, 'notes.txt'), 'utf8')).toBe('original content\n');
    expect(readFileSync(join(displaced, 'notes.txt'), 'utf8')).toBe('original content\n');
  });

  it('recovers an interrupted apply before restart when root identity matches and refuses when identity mismatches', async () => {
    const fixture = await createStagedReview('interrupted');
    const reviewId = 'swr_remount_interrupted';
    const rollbackRoot = rollbackRootFor(fixture.stagingRoot, reviewId);
    const snapshotDir = join(rollbackRoot, 'files');
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'notes.txt'), 'original content\n', 'utf8');
    await chmod(join(snapshotDir, 'notes.txt'), 0o644);
    const targetRealPath = await realpath(fixture.targetRoot);
    await writeFile(
      join(rollbackRoot, 'ready.json'),
      `${JSON.stringify({
        changeSetId: fixture.changeSet.id,
        replacementPaths: fixture.changeSet.changedPaths.map((entry) => entry.path),
        reviewId,
        stagingRootIdentity: fixture.stagingStats.identity,
        targetRootDigest: `sha256:${createHash('sha256')
          .update(Buffer.from(targetRealPath))
          .digest('hex')}`,
        targetRootIdentity: fixture.targetStats.identity,
        version: 1,
        workspaceId: WORKSPACE_ID,
      })}\n`,
      'utf8'
    );

    // Simulate an apply interrupted after writing the target file bytes but before persisting DB state.
    await writeFile(join(fixture.targetRoot, 'notes.txt'), 'updated by worker\n', 'utf8');

    // A device-only mismatch must still refuse recovery without touching the directory.
    await expect(
      applyStagedFilesystemChanges({
        appliedAt: fixture.timestamp,
        before: fixture.before,
        changeSet: fixture.changeSet,
        persistResult: () => {},
        reviewId,
        stagingRoot: fixture.stagingRoot,
        stagingRootIdentity: fixture.stagingStats.identity,
        targetRoot: fixture.targetRoot,
        targetRootIdentity: `${fixture.targetStats.dev + 1n}:${fixture.targetStats.ino}`,
        workspaceId: WORKSPACE_ID,
      })
    ).rejects.toMatchObject({
      code: 'workspace_sync_review_failed',
      status: 404,
    });
    expect(readFileSync(join(fixture.targetRoot, 'notes.txt'), 'utf8')).toBe('updated by worker\n');

    // With matching recorded dev:ino identity, interrupted recovery rolls back and completes apply.
    const recovered = await applyStagedFilesystemChanges({
      appliedAt: fixture.timestamp,
      before: fixture.before,
      changeSet: fixture.changeSet,
      persistResult: () => {},
      reviewId,
      stagingRoot: fixture.stagingRoot,
      stagingRootIdentity: fixture.stagingStats.identity,
      targetRoot: fixture.targetRoot,
      targetRootIdentity: fixture.targetStats.identity,
      workspaceId: WORKSPACE_ID,
    });
    expect(recovered.status).toBe('applied');
    expect(readFileSync(join(fixture.targetRoot, 'notes.txt'), 'utf8')).toBe('updated by worker\n');
    await rm(rollbackRoot, { force: true, recursive: true });
  });
});
