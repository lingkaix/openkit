import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import { isAdmittedDataRootDatabasePath } from '../workspace/data-root-backup.js';
import {
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
} from '../workspace/workspace-backup-bundle.js';
import {
  admitSealedWorkspaceBackupPath,
  buildDataRootBackupOmissions,
  classifyDataRootBackupPath,
  classifyWorkspaceBackupPath,
  collectExcludedWorkspaceBackupSummary,
  DATA_ROOT_EXCLUDED_DIRS,
  inventoryContainsForbiddenChannelState,
  isAdmittedSqliteShmSidecarPath,
  isBootstrapTokenPath,
  isForbiddenChannelStatePath,
  isWorkspaceBackupExcludedDir,
  isWorkspaceBackupExcludedPath,
  isWorkspaceUnresolvedRestoreDir,
  WORKSPACE_BACKUP_EXCLUDED_DIRS,
} from './backup-set.js';

function instantiatePattern(pattern: string): string {
  return pattern.replace(/\*/g, 'sample_1');
}

describe('backup-set single decision owner', () => {
  it('owns the canonical Workspace excluded directories without swallowing regular files of the same name and refuses unresolved restore paths once', () => {
    expect(WORKSPACE_BACKUP_EXCLUDED_DIRS).toEqual(['indexes', 'logs', 'projections']);
    for (const dir of ['indexes', 'logs', 'projections']) {
      expect(isWorkspaceBackupExcludedDir(dir)).toBe(true);
      expect(isWorkspaceBackupExcludedPath(`${dir}/sub/file.bin`)).toBe(true);
      expect(isWorkspaceBackupExcludedPath(dir)).toBe(false);
      expect(
        classifyWorkspaceBackupPath(dir, { kind: 'file', admittedDatabases: new Set() })
      ).toEqual({ action: 'include' });
      expect(
        classifyWorkspaceBackupPath(dir, { kind: 'directory', admittedDatabases: new Set() })
      ).toEqual({
        action: 'exclude',
        category: 'rebuildable',
        reason: 'reconstructible-projection',
        omission: { what: `projection:${dir}`, reason: 'reconstructible-projection' },
      });
    }
    expect(isWorkspaceBackupExcludedDir('files')).toBe(false);
    expect(isWorkspaceBackupExcludedDir('quarantine')).toBe(false);
    expect(isWorkspaceBackupExcludedPath('files/logs/note.txt')).toBe(false);
    expect(
      classifyWorkspaceBackupPath('knowledge/indexes/gen/test.bin', {
        kind: 'file',
        admittedDatabases: new Set(),
      })
    ).toEqual({ action: 'include' });

    // Single sealed-bundle admission gate refuses unresolved restore paths instead of silently excluding them.
    expect(
      admitSealedWorkspaceBackupPath('files/notes-shm', {
        kind: 'file',
        admittedDatabases: new Set(['db/workspace.sqlite']),
      })
    ).toBe(true);
    expect(
      admitSealedWorkspaceBackupPath('indexes/gen1/old.idx', {
        kind: 'file',
        admittedDatabases: new Set(['db/workspace.sqlite']),
      })
    ).toBe(false);
    expect(() =>
      admitSealedWorkspaceBackupPath('.restore-stage-gen1/marker', {
        kind: 'file',
        admittedDatabases: new Set(['db/workspace.sqlite']),
      })
    ).toThrow(/unresolved restore staging/i);
  });

  it('enforces the exclusion lists across every declared excluded directory without swallowing regular files of the same name', () => {
    const admittedDatabases = new Set([
      'server/db/core.sqlite',
      'server/knowledge/knowledge.sqlite',
      'server/extensions/nanohost/state.sqlite',
      'users/sample_1/db/user.sqlite',
      'workspaces/ws_1/db/ws_ws_1.gen_1.sqlite',
      'workspaces/ws_1/light-apps/app_1/data.sqlite',
    ]);

    // Every entry in DATA_ROOT_EXCLUDED_DIRS excludes directories and descendants, never a regular file of the same name.
    for (const rule of DATA_ROOT_EXCLUDED_DIRS) {
      const concrete = instantiatePattern(rule.pattern);
      expect(
        classifyDataRootBackupPath(concrete, { kind: 'directory', admittedDatabases }),
        `${concrete} excluded dir`
      ).toEqual({ action: 'exclude', category: rule.category, reason: rule.pattern });
      expect(
        classifyDataRootBackupPath(`${concrete}/item.bin`, {
          kind: 'file',
          admittedDatabases,
        }),
        `${concrete} excluded descendant`
      ).toEqual({ action: 'exclude', category: rule.category, reason: rule.pattern });
      expect(
        classifyDataRootBackupPath(concrete, { kind: 'file', admittedDatabases }),
        `regular file named like excluded dir ${concrete}`
      ).toEqual({ action: 'include' });
    }

    // Outside the exclusion lists, ordinary neighbours, quarantine, and admitted SQLite databases/WAL files are included, while exact -shm sidecars are excluded and lookalikes survive.
    for (const includedPath of [
      'custom-operator-neighbour.txt',
      'server/catalog/future-owner.bin',
      'users/sample_1/db/future-owner.json',
      'server/quarantine/item.bin',
      'users/sample_1/quarantine/item.bin',
      'workspaces/ws_1/files/notes-shm',
    ]) {
      expect(
        classifyDataRootBackupPath(includedPath, { kind: 'file', admittedDatabases }),
        includedPath
      ).toEqual({ action: 'include' });
    }
    for (const dbPath of admittedDatabases) {
      expect(isAdmittedDataRootDatabasePath(dbPath), dbPath).toBe(true);
      expect(isAdmittedSqliteShmSidecarPath(`${dbPath}-shm`, admittedDatabases), dbPath).toBe(true);
      expect(
        classifyDataRootBackupPath(`${dbPath}-shm`, { kind: 'file', admittedDatabases })
      ).toEqual({
        action: 'exclude',
        category: 'rebuildable',
        reason: 'sqlite-shm-sidecar',
      });
      expect(
        classifyDataRootBackupPath(`${dbPath}-wal`, { kind: 'file', admittedDatabases })
      ).toEqual({ action: 'include' });
    }

    // Forbidden paths and unresolved restore paths keep their strict boundaries.
    expect(isForbiddenChannelStatePath('server/extensions/channels/state.sqlite')).toBe(true);
    expect(isForbiddenChannelStatePath('server/extensions/channels-other/state.sqlite')).toBe(
      false
    );
    expect(
      inventoryContainsForbiddenChannelState([
        { path: 'server/db/core.sqlite' },
        { path: 'server/extensions/channels/state.sqlite' },
      ])
    ).toBe(true);
    expect(isBootstrapTokenPath('server/files/auth/bootstrap-token.txt')).toBe(true);
    expect(
      classifyDataRootBackupPath('server/files/auth/bootstrap-token.txt', { kind: 'file' })
    ).toEqual({ action: 'exclude', category: 'forbidden', reason: 'bootstrap-token' });
    expect(isWorkspaceUnresolvedRestoreDir('.restore')).toBe(true);
    expect(classifyDataRootBackupPath('workspaces/.restore', { kind: 'directory' })).toEqual({
      action: 'include',
    });
    expect(classifyDataRootBackupPath('workspaces/.restore', { kind: 'file' })).toEqual({
      action: 'refuse',
      reason: 'unresolved-workspace-restore',
    });
    expect(classifyDataRootBackupPath('workspaces/.restore/ws_1', { kind: 'directory' })).toEqual({
      action: 'refuse',
      reason: 'unresolved-workspace-restore',
    });
  });

  it('counts excluded earlier Workspace backups through the bounded seal reader, handles a regular file at server/backups, and always reports external dependencies', () => {
    // A-FLT-70, A-STO-31
    const dir = mkdtempSync(join(tmpdir(), 'openkit-backup-set-omissions-'));
    try {
      const deploymentId = 'dep_01960000-0000-7000-8000-000000000001';
      const ws1 = 'ws_01960000-0000-7000-8000-000000000001';
      const ws2 = 'ws_01960000-0000-7000-8000-000000000002';
      const digest = `sha256:${'a'.repeat(64)}`;
      const writeSealedBundle = (
        workspaceId: string,
        backupId: string,
        extra: Readonly<Record<string, unknown>>
      ) => {
        const bundleDir = join(dir, 'server', 'backups', 'workspaces', workspaceId, backupId);
        mkdirSync(bundleDir, { recursive: true });
        const manifest = {
          schemaVersion: 1,
          workspaceId,
          backupId,
          sourceDeploymentId: deploymentId,
          sourceGeneration: 1,
          purpose: 'backup',
          capturedRevision: 1,
          createdAt: '2027-01-02T00:00:00.000Z',
          request: null,
          inventory: [],
          directories: [],
          omissions: [],
          ...extra,
        };
        const manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
        writeFileSync(
          join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE),
          `${JSON.stringify(manifest, null, 2)}\n`,
          'utf8'
        );
        writeFileSync(
          join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE),
          `${JSON.stringify(
            {
              schemaVersion: 1,
              workspaceId,
              backupId,
              manifestDigest,
              sealedAt: '2027-01-02T00:00:01.000Z',
            },
            null,
            2
          )}\n`,
          'utf8'
        );
      };

      writeSealedBundle(ws1, 'wsbak_01960000-0000-7000-8000-000000000001', {
        request: {
          command: 'workspace.backup-daily',
          requestId: 'req-daily',
          actorId: 'daily-backup',
          inputHash: digest,
        },
      });
      writeSealedBundle(ws1, 'wsbak_01960000-0000-7000-8000-000000000002', {
        request: {
          command: 'workspace.backup-capture',
          requestId: 'req-manual',
          actorId: 'usr_1',
          inputHash: digest,
        },
      });
      writeSealedBundle(ws2, 'wsbak_01960000-0000-7000-8000-000000000003', {
        purpose: 'preservation',
        asFound: {
          damageDigest: digest,
          failedChecks: ['database'],
          archive: { bytes: 128, sha256: digest },
        },
      });
      const unsealedDir = join(
        dir,
        'server',
        'backups',
        'workspaces',
        ws2,
        'wsbak_01960000-0000-7000-8000-000000000004'
      );
      mkdirSync(unsealedDir, { recursive: true });
      writeFileSync(
        join(unsealedDir, WORKSPACE_BACKUP_MANIFEST_FILE),
        JSON.stringify({ purpose: 'backup', asFound: true }),
        'utf8'
      );

      const summary = collectExcludedWorkspaceBackupSummary(
        dir,
        ({ workspaceId, backupId, bundleDir }) => {
          const { manifest } = verifyServerWorkspaceBackupSealSync({
            bundleDir,
            expectedWorkspaceId: workspaceId,
            expectedBackupId: backupId,
            expectedDeploymentId: deploymentId,
            mayBeAsFound: true,
          });
          return {
            purpose: manifest.purpose,
            asFound: manifest.asFound,
            request: manifest.request,
          };
        }
      );
      expect(summary).toEqual({
        total: 4,
        manual: 1,
        asFound: 1,
        unreadable: 1,
        byWorkspace: { [ws1]: 2, [ws2]: 2 },
      });

      const omissions = buildDataRootBackupOmissions({
        excludedBackups: summary,
        legalHoldWorkspaceIds: new Set([ws1]),
        retainedWorkerVolumes: ['vol_b', 'vol_a', 'vol_b'],
      });
      expect(omissions).toEqual([
        { what: 'vault-master-key', reason: 'encrypted-without-key' },
        { what: 'channel-connections', reason: 'excluded' },
        {
          what: 'earlier-workspace-backups:4',
          reason: 'earlier-backups-excluded(manual=1,legal-hold=2,as-found=1,unreadable=1)',
        },
        { what: 'worker-volume:vol_a', reason: 'host-retained-volume-not-in-backup' },
        { what: 'worker-volume:vol_b', reason: 'host-retained-volume-not-in-backup' },
      ]);

      expect(
        buildDataRootBackupOmissions({
          excludedBackups: { total: 0, manual: 0, asFound: 0, unreadable: 0, byWorkspace: {} },
          legalHoldWorkspaceIds: new Set(),
          retainedWorkerVolumes: [],
        })
      ).toEqual([
        { what: 'vault-master-key', reason: 'encrypted-without-key' },
        { what: 'channel-connections', reason: 'excluded' },
      ]);

      // A regular file literally named server/backups or server returns an empty summary instead of throwing ENOTDIR.
      const fileBackupsRoot = join(dir, 'file-backups-root');
      mkdirSync(join(fileBackupsRoot, 'server'), { recursive: true });
      writeFileSync(join(fileBackupsRoot, 'server', 'backups'), 'stray-file\n', 'utf8');
      expect(collectExcludedWorkspaceBackupSummary(fileBackupsRoot, () => null)).toEqual({
        total: 0,
        manual: 0,
        asFound: 0,
        unreadable: 0,
        byWorkspace: {},
      });
      const fileServerRoot = join(dir, 'file-server-root');
      mkdirSync(fileServerRoot, { recursive: true });
      writeFileSync(join(fileServerRoot, 'server'), 'stray-server-file\n', 'utf8');
      expect(collectExcludedWorkspaceBackupSummary(fileServerRoot, () => null)).toEqual({
        total: 0,
        manual: 0,
        asFound: 0,
        unreadable: 0,
        byWorkspace: {},
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
