// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  copyRoot,
  disposeCores,
  ok,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { DIFFERENT_VERSION_BACKUP_MESSAGE, NEWER_VERSION_BACKUP_MESSAGE } from './migrate.js';

function appendFutureLedgerRow(sqlitePath: string): void {
  const db = new Database(sqlitePath);
  try {
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
      'future-hash',
      1899999999999
    );
  } finally {
    db.close();
  }
}

async function filesIn(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name));
}

describe('later-version backups are refused with the shared different-version message before any change', () => {
  afterAll(disposeCores);

  it('refuses a Workspace backup and a deployment backup whose migration ledger names a later version', async () => {
    const team = await seedTeam();
    const dataRoot = await copyRoot(team.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server' });
    try {
      const { workspaceId, owner, administrator } = team;
      const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
      expect(
        ok(
          await core.call(
            'workspace.backup-capture',
            { workspaceId, backupId, purpose: 'backup' },
            administrator.session
          )
        ).disposition
      ).toBe('sealed');
      const backupsDir = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
      const bundleDir = join(backupsDir, backupId);
      const wsDbPath = join(bundleDir, 'db', 'workspace.sqlite');
      const manifestPath = join(bundleDir, 'manifest.json');
      const sealPath = join(bundleDir, 'seal.json');

      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      const input = await reviewedRestore(core, workspaceId, backupId, administrator.session);
      appendFutureLedgerRow(wsDbPath);
      const wsBytes = Buffer.from(await readFile(wsDbPath));
      wsBytes[18] = 1;
      wsBytes[19] = 1;
      await writeFile(wsDbPath, wsBytes);
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        inventory: Array<{ path: string; bytes: number; sha256: string }>;
      };
      const dbEntry = manifest.inventory.find((entry) => entry.path === 'db/workspace.sqlite');
      expect(dbEntry).toBeDefined();
      dbEntry!.bytes = wsBytes.byteLength;
      dbEntry!.sha256 = `sha256:${createHash('sha256').update(wsBytes).digest('hex')}`;
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      const seal = JSON.parse(await readFile(sealPath, 'utf8')) as { manifestDigest: string };
      seal.manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
      await writeFile(sealPath, `${JSON.stringify(seal, null, 2)}\n`, 'utf8');

      const verifyRefused = await core.call(
        'workspace.backup-verify',
        { workspaceId, backupId },
        administrator.session
      );
      expect(verifyRefused.status).toBe(409);
      expect(verifyRefused.body.code).toBe('recovery_required');
      expect(verifyRefused.body.message).toBe(NEWER_VERSION_BACKUP_MESSAGE);

      const backupsBefore = await readdir(backupsDir);
      const restoreRefused = await core.call(
        'workspace.backup-restore',
        input,
        administrator.session
      );
      expect(restoreRefused.status).toBe(409);
      expect(restoreRefused.body.code).toBe('recovery_required');
      expect(restoreRefused.body.message).toBe(NEWER_VERSION_BACKUP_MESSAGE);
      expect(await readdir(backupsDir)).toEqual(backupsBefore);

      ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));

      const { backupId: deploymentBackupId } = ok(
        await core.call('backup.create', {}, administrator.session)
      );
      const deploymentBackupRoot = await copyRoot(join(`${dataRoot}.backups`, deploymentBackupId));
      const coreDbPath = join(deploymentBackupRoot, 'server', 'db', 'core.sqlite');
      appendFutureLedgerRow(coreDbPath);
      const coreBytes = await readFile(coreDbPath);
      const deploymentManifestPath = join(deploymentBackupRoot, 'openkit-data-root-backup.json');
      const deploymentManifest = JSON.parse(await readFile(deploymentManifestPath, 'utf8')) as {
        contentInventory: Array<{ path: string; bytes: number; digest: string }>;
        contentDigest: string;
      };
      const coreEntry = deploymentManifest.contentInventory.find(
        (entry) => entry.path === 'server/db/core.sqlite'
      );
      expect(coreEntry).toBeDefined();
      coreEntry!.bytes = coreBytes.byteLength;
      coreEntry!.digest = `sha256:${createHash('sha256').update(coreBytes).digest('hex')}`;
      deploymentManifest.contentDigest = `sha256:${createHash('sha256')
        .update(JSON.stringify(deploymentManifest.contentInventory))
        .digest('hex')}`;
      await writeFile(
        deploymentManifestPath,
        `${JSON.stringify(deploymentManifest, null, 2)}\n`,
        'utf8'
      );

      const targetRoot = join(dirname(deploymentBackupRoot), 'restored-later');
      const refusedDeployment = await runRestoreCommand(
        '--backup-root',
        deploymentBackupRoot,
        '--data-root',
        targetRoot,
        '--replaces',
        'none'
      );
      expect(refusedDeployment.code, refusedDeployment.output).not.toBe(0);
      expect(refusedDeployment.output).toContain(NEWER_VERSION_BACKUP_MESSAGE);
      expect(await filesIn(targetRoot)).toEqual([]);

      // Negative control: an altered schema in a backup keeps the schema-mismatch reason and
      // never claims the backup was made by a different or newer version.
      const alteredBackupRoot = await copyRoot(join(`${dataRoot}.backups`, deploymentBackupId));
      const alteredCorePath = join(alteredBackupRoot, 'server', 'db', 'core.sqlite');
      const alteredDb = new Database(alteredCorePath);
      try {
        alteredDb.exec('CREATE TABLE extra_tampered_table (id INTEGER PRIMARY KEY)');
      } finally {
        alteredDb.close();
      }
      const alteredCoreBytes = await readFile(alteredCorePath);
      const alteredManifestPath = join(alteredBackupRoot, 'openkit-data-root-backup.json');
      const alteredManifest = JSON.parse(await readFile(alteredManifestPath, 'utf8')) as {
        contentInventory: Array<{ path: string; bytes: number; digest: string }>;
        contentDigest: string;
      };
      const alteredCoreEntry = alteredManifest.contentInventory.find(
        (entry) => entry.path === 'server/db/core.sqlite'
      )!;
      alteredCoreEntry.bytes = alteredCoreBytes.byteLength;
      alteredCoreEntry.digest = `sha256:${createHash('sha256').update(alteredCoreBytes).digest('hex')}`;
      alteredManifest.contentDigest = `sha256:${createHash('sha256')
        .update(JSON.stringify(alteredManifest.contentInventory))
        .digest('hex')}`;
      await writeFile(alteredManifestPath, `${JSON.stringify(alteredManifest, null, 2)}\n`, 'utf8');

      const alteredTarget = join(dirname(alteredBackupRoot), 'restored-altered');
      const refusedAltered = await runRestoreCommand(
        '--backup-root',
        alteredBackupRoot,
        '--data-root',
        alteredTarget,
        '--replaces',
        'none'
      );
      expect(refusedAltered.code, refusedAltered.output).not.toBe(0);
      expect(refusedAltered.output).toContain('schema does not match');
      expect(refusedAltered.output).not.toContain(DIFFERENT_VERSION_BACKUP_MESSAGE);
      expect(refusedAltered.output).not.toContain(NEWER_VERSION_BACKUP_MESSAGE);
      expect(await filesIn(alteredTarget)).toEqual([]);
    } finally {
      await core.stop();
    }
  });
});
