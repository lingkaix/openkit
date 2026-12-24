// openkit-test-platform: posix
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { FilesystemSnapshotManifest } from '../runtime/filesystem-workspace-sync.js';
import { getFilesystemWorkspaceStagingRoot } from '../runtime/workspace-filesystem-staging.js';
import { openWorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';

describe('filesystem workspace staging roots (retained reader)', () => {
  it('reads retained v1 staging root rows with canonical root identities', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-filesystem-staging-'));
    onTestFinished(() => rmSync(fixtureRoot, { force: true, recursive: true }));
    const dataRoot = join(fixtureRoot, 'data');
    mkdirSync(dataRoot);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    const before = {
      contentDigest: 'sha256:before',
      createdAt: '2026-07-05T00:00:00.000Z',
      entries: [],
      resourceId: 'fs_default',
      workspaceId,
      description: 'Retained snapshot annotation.',
    } satisfies FilesystemSnapshotManifest & { description: string };

    try {
      applyScopedMigrations(workspaceDb);
      workspaceDb.sqlite
        .prepare(
          `INSERT INTO workspace_filesystem_staging_roots (
            workspace_id, review_id, change_set_id, staging_root_path, target_root_path,
            before_manifest_json, created_at, updated_at, schema_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          workspaceId,
          'swr_fs_1',
          'wcs_fs_1',
          '/tmp/staging',
          '/tmp/target',
          JSON.stringify({
            before,
            stagingRootIdentity: '1:100',
            targetRootIdentity: '1:200',
          }),
          '2026-07-05T00:00:01.000Z',
          '2026-07-05T00:00:01.000Z'
        );

      const stored = getFilesystemWorkspaceStagingRoot(workspaceDb, workspaceId, 'swr_fs_1');
      expect(stored).toEqual({
        workspaceId,
        reviewId: 'swr_fs_1',
        changeSetId: 'wcs_fs_1',
        stagingRootPath: '/tmp/staging',
        stagingRootIdentity: '1:100',
        targetRootPath: '/tmp/target',
        targetRootIdentity: '1:200',
        before,
        createdAt: '2026-07-05T00:00:01.000Z',
        updatedAt: '2026-07-05T00:00:01.000Z',
      });
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('refuses an unknown staging version before payload decode', () => {
    const fixtureRoot = mkdtempSync(
      join(tmpdir(), 'openkit-workspace-filesystem-staging-version-')
    );
    onTestFinished(() => rmSync(fixtureRoot, { force: true, recursive: true }));
    const dataRoot = join(fixtureRoot, 'data');
    mkdirSync(dataRoot);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);

    try {
      applyScopedMigrations(workspaceDb);
      workspaceDb.sqlite
        .prepare(
          `INSERT INTO workspace_filesystem_staging_roots (
            workspace_id, review_id, change_set_id, staging_root_path, target_root_path,
            before_manifest_json, created_at, updated_at, schema_version
          ) VALUES (?, ?, ?, ?, ?, '{', ?, ?, 2)`
        )
        .run(
          workspaceId,
          'swr_fs_1',
          'wcs_fs_1',
          '/tmp/staging',
          '/tmp/target',
          '2026-07-05T00:00:01.000Z',
          '2026-07-05T00:00:01.000Z'
        );

      expect(() => getFilesystemWorkspaceStagingRoot(workspaceDb, workspaceId, 'swr_fs_1')).toThrow(
        'Unsupported retained record format.'
      );
    } finally {
      workspaceDb.sqlite.close();
    }
  });
});
