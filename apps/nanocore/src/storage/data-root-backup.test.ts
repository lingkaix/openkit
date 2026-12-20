import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { LightAppSchemaInput } from '@openkit/protocol/retained';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { verifyOpenKitAccessTokenRecord } from '../auth/access-token-verification.js';
import {
  createLightApp,
  createRecord,
  getRecord,
  listLightAppSnapshots,
  rollbackLightAppSnapshot,
  updateLightAppSchema,
} from '../generative-kernel/commands.js';
import { FsStore } from '../lib/store.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  observeSyncPublication,
  publicationSyncFailure,
  runDataRootPublicationAttempt,
  setOwnerOnlyDefaultAcl,
} from '../test-support/sync-publication.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  admitPlacementTestMember,
  removePlacementTestMember,
  runPlacementMembershipSql,
} from '../test-support/workspace-membership-location.js';
import {
  bindThreadMaterial,
  createWorkspaceMaterial,
  saveWorkspaceMaterialRevision,
} from '../workspace-materials.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import {
  assertBackupMatchesPredecessor,
  assertExternalColdBackupDestination,
  copyColdDataRoot,
  DATA_ROOT_BACKUP_MANIFEST_FILE,
  inventoryRegularFiles,
  restoreDataRootBackup,
  verifyDataRootBackupManifest,
  writeColdDataRootBackupManifest,
  writeHotDataRootBackup,
} from './data-root-backup.js';
import { runDataRootRestoreCli } from './data-root-restore-cli.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';

const timestamp = '2026-07-06T00:00:00.000Z';

function initializeRestoreSource(dataRoot: string): string {
  const core = openCoreDb(dataRoot);
  try {
    applyMigrations(core);
  } finally {
    core.sqlite.close();
  }
  return readDataRootLayoutMarker(dataRoot).deploymentId;
}

vi.mock('node:fs', async (load) => {
  const { publicationFileSystem } = await import('../test-support/sync-publication.js');
  return publicationFileSystem(await load<typeof import('node:fs')>());
});

/** Creates just enough bytes to exercise the hot, cold and restore publication boundaries. */
function backupPublicationFixture() {
  const parent = mkdtempSync(join(tmpdir(), 'openkit-backup-publication-'));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const dataRoot = join(parent, 'data');
  const backupRoot = join(parent, 'external', 'backup');
  const relativeFile = join('files', 'captured.txt');
  mkdirSync(join(dataRoot, 'files'), { recursive: true });
  writeFileSync(join(dataRoot, relativeFile), 'captured bytes\n');
  return {
    parent,
    dataRoot,
    backupRoot,
    relativeFile,
    input: {
      dataRoot,
      backupRoot,
      backupId: testEntityId('drb', 'durable_backup'),
      sourceDeploymentId: testEntityId('dep', 'durable_backup'),
      startedAt: timestamp,
      completedAt: timestamp,
    },
  };
}

/** Keeps both publication modes on their real copy and manifest entry points. */
async function captureBackup(
  mode: 'hot' | 'cold',
  input: ReturnType<typeof backupPublicationFixture>['input']
) {
  if (mode === 'hot') return writeHotDataRootBackup(input);
  const copiedManifestMode = copyColdDataRoot(input);
  return writeColdDataRootBackupManifest(input, copiedManifestMode);
}

describe('data-root backup manifest', () => {
  describe.each(['cold', 'hot'] as const)('%s backup durability', (mode) => {
    describe('round two capture', () => {
      it('uses the inherited owner-only default ACL when creating the manifest', async (context) => {
        const { backupRoot, input } = backupPublicationFixture();
        const backupParent = dirname(backupRoot);
        mkdirSync(backupParent);
        setOwnerOnlyDefaultAcl(backupParent, context);
        const priorUmask = process.umask(0o022);
        try {
          await captureBackup(mode, input);
          expect(statSync(join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE)).mode & 0o777).toBe(
            0o600
          );
        } finally {
          process.umask(priorUmask);
        }
      });

      it('leaves a failed capture of a restored root unverifiable under its prior ID', async () => {
        const { parent, backupRoot, relativeFile, input } = backupPublicationFixture();
        input.sourceDeploymentId = initializeRestoreSource(input.dataRoot);
        const nestedManifestName = join('files', DATA_ROOT_BACKUP_MANIFEST_FILE);
        writeFileSync(join(input.dataRoot, nestedManifestName), 'retained payload\n');
        const sourceManifest = await captureBackup('cold', input);
        const restoredRoot = join(parent, 'restored');
        await restoreDataRootBackup({ backupRoot, dataRoot: restoredRoot });
        const retainedManifest = join(restoredRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
        chmodSync(retainedManifest, 0o640);
        expect(verifyDataRootBackupManifest({ backupRoot: restoredRoot }).manifest.id).toBe(
          sourceManifest.manifest.id
        );
        const next = {
          ...input,
          dataRoot: restoredRoot,
          backupRoot: join(parent, 'failed-backup'),
          backupId: testEntityId('drb', 'durable_restored_backup'),
        };
        const failedPath = join(next.backupRoot, relativeFile);
        observeSyncPublication((path) => path === failedPath);

        await expect(captureBackup(mode, next)).rejects.toBe(publicationSyncFailure);

        expect(() => verifyDataRootBackupManifest({ backupRoot: next.backupRoot })).toThrow(
          expect.objectContaining({ code: 'ENOENT' })
        );
        expect(existsSync(join(next.backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE))).toBe(false);
        const retryRoot = join(parent, 'durable-backup');
        const retried = await captureBackup(mode, { ...next, backupRoot: retryRoot });
        expect(retried.manifest.id).toBe(next.backupId);
        expect(readFileSync(join(retryRoot, nestedManifestName), 'utf8')).toBe(
          'retained payload\n'
        );
        const predecessor = inventoryRegularFiles(restoredRoot);
        if (mode === 'cold') {
          assertBackupMatchesPredecessor(retried, predecessor);
        } else {
          const coreMember = 'server/db/core.sqlite';
          const keep = ({ path }: { path: string }) =>
            path !== coreMember && !path.startsWith(`${coreMember}-`);
          assertBackupMatchesPredecessor(
            {
              ...retried,
              manifest: {
                ...retried.manifest,
                contentInventory: retried.manifest.contentInventory.filter(keep),
              },
            },
            predecessor.filter(keep)
          );
          const restoredAgain = join(parent, 'restored-hot-copy');
          await restoreDataRootBackup({ backupRoot: retryRoot, dataRoot: restoredAgain });
          expect(existsSync(join(restoredAgain, coreMember))).toBe(true);
        }
        expect(statSync(join(retryRoot, DATA_ROOT_BACKUP_MANIFEST_FILE)).mode & 0o777).toBe(0o640);
      });
    });

    it('commits the captured tree, publishes the manifest, then commits both directory entries', async () => {
      const { parent, backupRoot, relativeFile, input } = backupPublicationFixture();
      const backupParent = dirname(backupRoot);
      const capturedFile = join(backupRoot, relativeFile);
      const manifest = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
      const events = observeSyncPublication();

      const backup = await captureBackup(mode, input);

      const renameAt = events.findIndex(
        (event) => event.kind === 'rename' && event.path === manifest
      );
      expect(renameAt).toBeGreaterThan(0);
      const rename = events[renameAt];
      if (rename?.kind !== 'rename') throw new Error('Missing manifest rename.');
      const syncs = events.slice(0, renameAt).filter((event) => event.kind === 'sync');
      const paths = syncs.map((event) => event.path);
      expect(paths).toEqual(
        expect.arrayContaining([capturedFile, dirname(capturedFile), backupRoot, rename.from])
      );
      expect(paths.indexOf(capturedFile)).toBeLessThan(paths.indexOf(dirname(capturedFile)));
      expect(paths.indexOf(dirname(capturedFile))).toBeLessThan(paths.indexOf(backupRoot));
      expect(paths.indexOf(backupRoot)).toBeLessThan(paths.indexOf(rename.from));
      expect(paths).toContain(parent);
      expect(events.slice(renameAt + 1)).toEqual([
        { kind: 'sync', path: backupRoot },
        { kind: 'sync', path: backupParent },
      ]);
      expect(backup.checkedFiles).toEqual([relativeFile]);
    });

    it('withholds manifest publication and success if captured file sync fails', async () => {
      const { dataRoot, backupRoot, relativeFile, input } = backupPublicationFixture();
      observeSyncPublication((path) => path === join(backupRoot, relativeFile));

      await expect(captureBackup(mode, input)).rejects.toBe(publicationSyncFailure);

      expect(existsSync(join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE))).toBe(false);
      expect(readFileSync(join(dataRoot, relativeFile), 'utf8')).toBe('captured bytes\n');
    });

    it('withholds success if the external parent sync fails after manifest publication', async () => {
      const { backupRoot, input } = backupPublicationFixture();
      const manifest = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
      observeSyncPublication((path) => path === dirname(backupRoot) && existsSync(manifest));

      await expect(captureBackup(mode, input)).rejects.toBe(publicationSyncFailure);

      expect(verifyDataRootBackupManifest({ backupRoot }).manifest.id).toBe(input.backupId);
    });
  });

  it('honors write access to a 0444 manifest and preserves replacement mode bits in round two', () => {
    const { backupRoot, input } = backupPublicationFixture();
    copyColdDataRoot(input);
    const original = writeColdDataRootBackupManifest(input);
    const manifestPath = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
    const next = { ...input, backupId: testEntityId('drb', 'durable_replacement_backup') };
    chmodSync(manifestPath, 0o444);

    if (process.getuid?.() === 0) {
      accessSync(manifestPath, constants.W_OK);
      expect(writeColdDataRootBackupManifest(next).manifest.id).toBe(next.backupId);
      expect(statSync(manifestPath).mode & 0o777).toBe(0o444);
    } else {
      expect(() => writeColdDataRootBackupManifest(next)).toThrow(
        expect.objectContaining({ code: 'EACCES' })
      );
      expect(verifyDataRootBackupManifest({ backupRoot }).manifest.id).toBe(original.manifest.id);
    }

    chmodSync(manifestPath, 0o640);
    expect(writeColdDataRootBackupManifest(next).manifest.id).toBe(next.backupId);
    expect(statSync(manifestPath).mode & 0o777).toBe(0o640);
  });

  describe.each(['cold', 'hot'] as const)('%s writer identifier admission', (mode) => {
    it.each([
      { field: 'backupId', value: 'backup_invalid', name: 'malformed backup' },
      {
        field: 'backupId',
        value: testEntityId('ws', 'backup_wrong_kind'),
        name: 'wrong-kind backup',
      },
      { field: 'sourceDeploymentId', value: 'deployment_invalid', name: 'malformed deployment' },
      {
        field: 'sourceDeploymentId',
        value: testEntityId('drb', 'deployment_wrong_kind'),
        name: 'wrong-kind deployment',
      },
    ] as const)('refuses $name before replacing any backup bytes', async ({ field, value }) => {
      const parent = mkdtempSync(join(tmpdir(), 'openkit-backup-id-admission-'));
      const dataRoot = join(parent, 'source');
      const backupRoot = join(parent, 'backup');
      mkdirSync(dataRoot);
      mkdirSync(backupRoot);
      writeFileSync(join(dataRoot, 'source.txt'), 'unchanged source bytes\n');
      writeFileSync(join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE), 'unchanged prior manifest\n');
      writeFileSync(join(backupRoot, 'prior.txt'), 'unchanged backup bytes\n');
      const sourceBefore = inventoryRegularFiles(dataRoot);
      const backupBefore = inventoryRegularFiles(backupRoot);
      const input = {
        backupId: testEntityId('drb', 'admitted_backup'),
        sourceDeploymentId: testEntityId('dep', 'admitted_deployment'),
        backupRoot,
        dataRoot,
        startedAt: timestamp,
        completedAt: timestamp,
        [field]: value,
      };
      try {
        const refusal = expect.objectContaining({
          name: 'ZodError',
          issues: expect.arrayContaining([expect.objectContaining({ code: 'invalid_format' })]),
        });
        if (mode === 'hot')
          await expect(writeHotDataRootBackup(input)).rejects.toThrowError(refusal);
        else expect(() => writeColdDataRootBackupManifest(input)).toThrowError(refusal);
        expect(inventoryRegularFiles(dataRoot)).toEqual(sourceBefore);
        expect(inventoryRegularFiles(backupRoot)).toEqual(backupBefore);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });
  });

  it('copies a cold backup without a maintenance-owned live lock', () => {
    const parent = mkdtempSync(join(tmpdir(), 'openkit-data-root-cold-copy-'));
    const dataRoot = join(parent, 'data');
    const backupRoot = join(parent, 'external', 'backup');
    const lockPath = join(dataRoot, 'server', 'runtime', 'nanocore.lock');

    mkdirSync(join(dataRoot, 'server', 'runtime'), { recursive: true });
    writeFileSync(join(dataRoot, 'preserved.txt'), 'preserved\n');
    writeFileSync(lockPath, 'maintenance lock\n');

    assertExternalColdBackupDestination(dataRoot, backupRoot);
    copyColdDataRoot({ backupRoot, dataRoot, omitActiveDataRootLock: true });

    expect(readFileSync(join(backupRoot, 'preserved.txt'), 'utf8')).toBe('preserved\n');
    expect(existsSync(join(backupRoot, 'server', 'runtime', 'nanocore.lock'))).toBe(false);
  });

  it('retains owner-only vault directory mode through hot backup and restore under umask 022', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'openkit-data-root-vault-mode-'));
    const previousUmask = process.umask(0o022);

    try {
      const dataRoot = join(parent, 'data');
      const backupRoot = join(parent, 'backup');
      const restoredRoot = join(parent, 'restored', 'data');
      const vaultDir = join(dataRoot, 'server', 'vault');
      const vaultFile = join(vaultDir, 'secret.bin');
      onTestFinished(() => {
        // Restore only fixture permissions after the backup and restore mode assertions.
        for (const root of [dataRoot, backupRoot, restoredRoot]) {
          const path = join(root, 'server', 'readonly');
          if (existsSync(path)) chmodSync(path, 0o755);
        }
        rmSync(parent, { recursive: true, force: true });
      });

      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      const sourceDeploymentId = initializeRestoreSource(dataRoot);
      chmodSync(vaultDir, 0o700);
      chmodSync(join(dataRoot, 'server'), 0o755);
      writeFileSync(vaultFile, 'secret\n', { mode: 0o600 });
      chmodSync(vaultFile, 0o600);
      const readonlyDir = join(dataRoot, 'server', 'readonly');
      mkdirSync(readonlyDir, { recursive: true });
      writeFileSync(join(readonlyDir, 'note.txt'), 'note\n');
      chmodSync(readonlyDir, 0o555);
      const stickyDir = join(dataRoot, 'server', 'sticky');
      mkdirSync(stickyDir, { recursive: true });
      chmodSync(stickyDir, 0o1777);
      const stickySupported = (statSync(stickyDir).mode & 0o7777) === 0o1777;

      expect(statSync(vaultDir).mode & 0o777).toBe(0o700);
      expect(statSync(vaultFile).mode & 0o777).toBe(0o600);

      await writeHotDataRootBackup({
        dataRoot,
        backupRoot,
        backupId: testEntityId('drb', 'drbak_vault_mode'),
        sourceDeploymentId,
        startedAt: timestamp,
        completedAt: timestamp,
      });

      expect(statSync(join(backupRoot, 'server', 'vault')).mode & 0o777).toBe(0o700);
      expect(statSync(join(backupRoot, 'server', 'vault', 'secret.bin')).mode & 0o777).toBe(0o600);
      expect(statSync(join(backupRoot, 'server')).mode & 0o777).toBe(0o755);
      expect(statSync(join(backupRoot, 'server', 'readonly')).mode & 0o777).toBe(0o555);
      if (stickySupported) {
        expect(statSync(join(backupRoot, 'server', 'sticky')).mode & 0o7777).toBe(0o1777);
      }

      await restoreDataRootBackup({ backupRoot, dataRoot: restoredRoot });

      expect(statSync(join(restoredRoot, 'server', 'vault')).mode & 0o777).toBe(0o700);
      expect(statSync(join(restoredRoot, 'server', 'vault', 'secret.bin')).mode & 0o777).toBe(
        0o600
      );
      expect(statSync(join(restoredRoot, 'server')).mode & 0o777).toBe(0o755);
      expect(statSync(join(restoredRoot, 'server', 'readonly')).mode & 0o777).toBe(0o555);
      if (stickySupported) {
        expect(statSync(join(restoredRoot, 'server', 'sticky')).mode & 0o7777).toBe(0o1777);
      }
    } finally {
      process.umask(previousUmask);
      // Restore only fixture permissions after proving backup and restore preserved them.
      for (const root of ['data', 'backup', 'restored/data']) {
        const directory = join(parent, root, 'server', 'readonly');
        if (existsSync(directory)) chmodSync(directory, 0o755);
      }
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('writes and verifies a cold backup manifest over a copied data root', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-data-root-backup-'));
    mkdirSync(join(root, 'server'), { recursive: true });
    mkdirSync(join(root, 'users', 'usr_00000000-0000-7000-8000-000000000001'), { recursive: true });
    writeFileSync(join(root, 'server', 'layout.json'), '{"layoutVersion":1}\n');
    writeFileSync(
      join(root, 'users', 'usr_00000000-0000-7000-8000-000000000001', 'profile.json'),
      '{"id":"usr_00000000-0000-7000-8000-000000000001"}\n'
    );

    const verified = writeColdDataRootBackupManifest({
      backupRoot: root,
      backupId: testEntityId('drb', 'drbak_demo'),
      sourceDeploymentId: 'dep_00000000-0000-7562-9a88-afe7e367ea27',
      startedAt: timestamp,
      completedAt: timestamp,
    });

    expect(existsSync(join(root, DATA_ROOT_BACKUP_MANIFEST_FILE))).toBe(true);
    expect(verified.manifest.consistency).toBe('clean');
    expect(verified.checkedFiles).toEqual([
      'server/layout.json',
      'users/usr_00000000-0000-7000-8000-000000000001/profile.json',
    ]);
  });

  it('rejects tampered backup files and extra files', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-data-root-backup-'));
    mkdirSync(join(root, 'server'), { recursive: true });
    writeFileSync(join(root, 'server', 'layout.json'), '{"layoutVersion":1}\n');
    writeColdDataRootBackupManifest({
      backupRoot: root,
      backupId: testEntityId('drb', 'drbak_demo'),
      sourceDeploymentId: 'dep_00000000-0000-7562-9a88-afe7e367ea27',
      startedAt: timestamp,
      completedAt: timestamp,
    });

    writeFileSync(join(root, 'server', 'layout.json'), '{"layoutVersion":2}\n');
    expect(() => verifyDataRootBackupManifest({ backupRoot: root })).toThrow(
      'Digest mismatch for backup file server/layout.json'
    );

    const extraRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-backup-'));
    mkdirSync(join(extraRoot, 'server'), { recursive: true });
    writeFileSync(join(extraRoot, 'server', 'layout.json'), '{"layoutVersion":1}\n');
    writeColdDataRootBackupManifest({
      backupRoot: extraRoot,
      backupId: testEntityId('drb', 'drbak_demo'),
      sourceDeploymentId: 'dep_00000000-0000-7562-9a88-afe7e367ea27',
      startedAt: timestamp,
      completedAt: timestamp,
    });
    writeFileSync(join(extraRoot, 'server', 'extra.json'), '{}\n');

    expect(() => verifyDataRootBackupManifest({ backupRoot: extraRoot })).toThrow(
      'Backup file missing from inventory: server/extra.json'
    );
  });

  it('rejects a changed inventory digest with every backup file intact', async () => {
    const { input, backupRoot } = backupPublicationFixture();
    const { manifest } = await captureBackup('cold', input);
    const manifestPath = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
    // Earlier writers stored these entry fields in a different order.
    const contentInventory = manifest.contentInventory.map(({ path, digest, bytes }) => ({
      path,
      digest,
      bytes,
    }));
    const digest = createHash('sha256').update(JSON.stringify(contentInventory)).digest('hex');
    const earlierManifest = { ...manifest, contentInventory, contentDigest: `sha256:${digest}` };
    writeFileSync(manifestPath, JSON.stringify(earlierManifest));
    expect(verifyDataRootBackupManifest({ backupRoot }).manifest).toEqual(earlierManifest);

    writeFileSync(
      manifestPath,
      JSON.stringify({ ...earlierManifest, contentDigest: `sha256:${'0'.repeat(64)}` })
    );
    expect(() => verifyDataRootBackupManifest({ backupRoot })).toThrow(
      'Backup manifest content digest does not match its inventory.'
    );
  });

  it('rejects a reordered backup inventory before creating restore staging', async () => {
    const { parent, input, backupRoot, dataRoot, relativeFile } = backupPublicationFixture();
    input.sourceDeploymentId = initializeRestoreSource(dataRoot);
    await captureBackup('cold', input);
    const manifestPath = join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const contentInventory = [...manifest.contentInventory].reverse();
    expect(contentInventory).not.toEqual(manifest.contentInventory);
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, contentInventory }));
    writeFileSync(join(dataRoot, relativeFile), 'current bytes\n');
    const stagingParent = join(parent, 'staging');

    await expect(
      restoreDataRootBackup({ backupRoot, dataRoot, stagingRoot: join(stagingParent, 'restore') })
    ).rejects.toThrow('Backup manifest content digest does not match its inventory.');
    expect(existsSync(stagingParent)).toBe(false);
    expect(readFileSync(join(dataRoot, relativeFile), 'utf8')).toBe('current bytes\n');
  });

  it('rejects unsupported backup required features', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-data-root-backup-'));
    mkdirSync(join(root, 'server'), { recursive: true });
    writeFileSync(join(root, 'server', 'layout.json'), '{"layoutVersion":1}\n');
    writeColdDataRootBackupManifest({
      backupRoot: root,
      backupId: testEntityId('drb', 'drbak_demo'),
      sourceDeploymentId: 'dep_00000000-0000-7562-9a88-afe7e367ea27',
      startedAt: timestamp,
      completedAt: timestamp,
    });
    const manifestPath = join(root, DATA_ROOT_BACKUP_MANIFEST_FILE);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.requiredFeatures = ['workspace.mount.fuse'];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    expect(() => verifyDataRootBackupManifest({ backupRoot: root })).toThrow(
      'Unsupported required feature: workspace.mount.fuse'
    );
  });

  it('captures canonical files and SQLite in one pause before a pending Core writer resumes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-backup-core-pause-'));
    let closeDatabase: (() => void) | undefined;
    let settleWriter: Promise<void> | undefined;
    onTestFinished(async () => {
      try {
        await settleWriter;
      } finally {
        closeDatabase?.();
        rmSync(root, { recursive: true, force: true });
      }
    });
    const dataRoot = join(root, 'source');
    const backupRoot = join(root, 'backup');
    const store = await createDemoStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    await store.updateWorkspace(workspaceId, { name: 'Before callback' });
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    applyScopedMigrations(workspaceDb);
    closeDatabase = () => workspaceDb.sqlite.close();
    workspaceDb.sqlite.pragma('journal_mode = WAL');
    workspaceDb.sqlite.pragma('wal_autocheckpoint = 0');
    const configPath = join('workspaces', workspaceId, 'config', 'workspace.jsonc');
    const databasePath = relative(dataRoot, workspaceDbPath(dataRoot, workspaceId));
    let writerResumed = false;
    // One ordinary Core callback publishes both changes synchronously when capture releases it.
    const pendingWriter = new Promise<void>((resolve, reject) => {
      setImmediate(async () => {
        try {
          await store.updateWorkspace(workspaceId, { name: 'After callback' });
          createWorkspaceMaterial(workspaceDb, {
            acceptedAt: timestamp,
            actor: { kind: 'user', id: LOCAL_USER_ID },
            kind: 'markdown',
            requestId: 'backup-pending-material',
            sensitivity: 'internal',
            title: 'After callback',
          });
          writerResumed = true;
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    settleWriter = pendingWriter;

    await writeHotDataRootBackup({
      dataRoot,
      backupRoot,
      backupId: testEntityId('drb', 'backup_core_pause'),
      sourceDeploymentId: testEntityId('dep', 'backup_core_pause'),
      startedAt: timestamp,
      completedAt: timestamp,
    });

    expect(JSON.parse(readFileSync(join(backupRoot, configPath), 'utf8')).workspace.name).toBe(
      'Before callback'
    );
    expect(verifyDataRootBackupManifest({ backupRoot }).manifest.consistency).toBe(
      'crash-consistent'
    );
    const capturedDb = new Database(join(backupRoot, databasePath), { readonly: true });
    try {
      expect(capturedDb.prepare('SELECT COUNT(*) FROM workspace_materials').pluck().get()).toBe(0);
    } finally {
      capturedDb.close();
    }
    expect(writerResumed).toBe(false);
    await pendingWriter;
    expect(writerResumed).toBe(true);
    expect(JSON.parse(readFileSync(join(dataRoot, configPath), 'utf8')).workspace.name).toBe(
      'After callback'
    );
    expect(
      workspaceDb.sqlite.prepare('SELECT title FROM workspace_materials').pluck().all()
    ).toEqual(['After callback']);
  });

  it('restores same-deployment authority from a hot full-data-root backup', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-hot-source-'));
    const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-hot-backup-'));
    const restoredDataRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-hot-restored-'));
    mkdirSync(join(dataRoot, 'server', 'db'), { recursive: true });
    mkdirSync(join(dataRoot, 'users', 'usr_00000000-0000-7000-8000-000000000001'), {
      recursive: true,
    });
    writeFileSync(
      join(dataRoot, 'server', 'layout.json'),
      `${JSON.stringify({ schemaVersion: 1, layoutVersion: 1, deploymentId: testEntityId('dep', 'deployment_backup_test') })}\n`
    );
    writeFileSync(
      join(dataRoot, 'users', 'usr_00000000-0000-7000-8000-000000000001', 'profile.json'),
      '{"id":"usr_00000000-0000-7000-8000-000000000001"}\n'
    );

    const workspaceId = 'ws_00000000-0000-743a-9259-d9081224a961';
    const sourceDb = openCoreDb(dataRoot);
    applyMigrations(sourceDb);
    sourceDb.sqlite.pragma('user_version = 7');
    const createdAt = new Date(timestamp).getTime();
    sourceDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
        ) VALUES
          ('usr_00000000-0000-780b-b93c-e2479beb99f1', 'Backup Owner', 'backup-owner@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-76cb-b20d-44f52b4392e7', 'Backup Editor', 'backup-editor@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-7165-91a2-29989585336e', 'Backup Removed', 'backup-removed@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-76b4-848a-9317f97cc918', 'Backup Invitee', 'backup-invitee@example.com', false, ?, ?, 'human', 'active', NULL)`
      )
      .run(createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt, createdAt);
    recordWorkspaceOwnerMembership({
      coreDb: sourceDb,
      ownerUserId: 'usr_00000000-0000-780b-b93c-e2479beb99f1',
      workspaceId,
      now: new Date(timestamp),
    });
    admitPlacementTestMember(
      sourceDb,
      workspaceId,
      'usr_00000000-0000-76cb-b20d-44f52b4392e7',
      new Date(timestamp)
    );
    admitPlacementTestMember(
      sourceDb,
      workspaceId,
      'usr_00000000-0000-7165-91a2-29989585336e',
      new Date(timestamp)
    );
    removePlacementTestMember(
      sourceDb,
      workspaceId,
      'usr_00000000-0000-7165-91a2-29989585336e',
      new Date('2026-07-06T00:30:00.000Z')
    );
    runPlacementMembershipSql(sourceDb, workspaceId, (db) => {
      db.prepare(
        `INSERT INTO workspace_invitations (
          invitation_id, workspace_id, invitee_user_id, inviter_user_id,
          status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
        ) VALUES (
          'inv_00000000-0000-7848-9a05-d8546fadfe1d', ?, 'usr_00000000-0000-76b4-848a-9317f97cc918', 'usr_00000000-0000-780b-b93c-e2479beb99f1',
          'pending', '2026-07-13T00:00:00.000Z', NULL, NULL, NULL, 4, ?, ?
        )`
      ).run(workspaceId, timestamp, timestamp);
    });
    const issuedToken = createOpenKitAccessTokenRecord(sourceDb, {
      expiresAt: '2026-08-06T00:00:00.000Z',
      now: new Date(timestamp),
      ownerUserId: 'usr_00000000-0000-76cb-b20d-44f52b4392e7',
      scope: 'workspace',
      tokenId: 'token_backup_workspace',
      workspaceIds: [workspaceId],
    });
    await verifyOpenKitAccessTokenRecord(sourceDb, issuedToken.secret, {
      channel: 'cli',
      now: new Date('2026-07-06T01:00:00.000Z'),
      source: 'same-deployment-backup-test',
    });
    const authoritySql = {
      invitation: 'SELECT * FROM workspace_invitations WHERE invitation_id = ?',
      memberships: 'SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY user_id',
      registry: 'SELECT * FROM workspace_registry WHERE workspace_id = ?',
      tokenMetadata: `SELECT token_id, owner_user_id, scope, workspace_ids_json, status, issued_at,
                             expires_at, predecessor_token_id, rotated_grace_expires_at,
                             last_used_at, last_used_channel, last_used_source
                      FROM openkit_access_tokens WHERE token_id = ?`,
      users: 'SELECT * FROM users ORDER BY id',
    } as const;
    const sourceWorkspaceDb = new Database(workspaceDbPath(dataRoot, workspaceId), {
      readonly: true,
      fileMustExist: true,
    });
    const expectedAuthority = {
      invitation: sourceWorkspaceDb
        .prepare(authoritySql.invitation)
        .get('inv_00000000-0000-7848-9a05-d8546fadfe1d'),
      memberships: sourceWorkspaceDb.prepare(authoritySql.memberships).all(workspaceId),
      registry: sourceDb.sqlite.prepare(authoritySql.registry).get(workspaceId),
      tokenMetadata: sourceDb.sqlite.prepare(authoritySql.tokenMetadata).get(issuedToken.tokenId),
      users: sourceDb.sqlite.prepare(authoritySql.users).all(),
    };
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    applyScopedMigrations(workspaceDb);
    const material = createWorkspaceMaterial(workspaceDb, {
      acceptedAt: timestamp,
      actor: { kind: 'user', id: LOCAL_USER_ID },
      kind: 'markdown',
      requestId: 'backup-material-create',
      sensitivity: 'internal',
      title: 'Backup material',
    });
    const content = '# Backup material';
    saveWorkspaceMaterialRevision(workspaceDb, {
      acceptedAt: timestamp,
      actor: { kind: 'user', id: LOCAL_USER_ID },
      content,
      contentDigest: `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`,
      expectedRevisionId: null,
      materialId: material.materialId,
      requestId: 'backup-material-save',
    });
    bindThreadMaterial(workspaceDb, {
      acceptedAt: timestamp,
      expectedBindingState: 'not_bound',
      materialId: material.materialId,
      requestId: 'backup-material-bind',
      threadId: 'th_00000000-0000-71a4-b9b8-03317f9c1744',
    });

    const verified = await writeHotDataRootBackup({
      dataRoot,
      backupRoot,
      backupId: testEntityId('drb', 'drbak_hot'),
      sourceDeploymentId: testEntityId('dep', 'deployment_backup_test'),
      startedAt: timestamp,
      completedAt: '2026-07-06T00:00:01.000Z',
    });

    sourceDb.sqlite.pragma('user_version = 8');
    sourceWorkspaceDb.close();
    sourceDb.sqlite.close();
    workspaceDb.sqlite.close();

    expect(verified.manifest.backupMode).toBe('hot');
    expect(verified.manifest.consistency).toBe('crash-consistent');
    expect(verified.checkedFiles).toContain('server/db/core.sqlite');
    expect(verified.checkedFiles).toContain('server/layout.json');

    const backupDb = new Database(join(backupRoot, 'server', 'db', 'core.sqlite'), {
      readonly: true,
    });
    try {
      expect(backupDb.pragma('user_version', { simple: true })).toBe(7);
    } finally {
      backupDb.close();
    }
    const backupWorkspaceDb = new Database(workspaceDbPath(backupRoot, workspaceId), {
      readonly: true,
    });
    try {
      expect(
        backupWorkspaceDb.prepare('SELECT COUNT(*) FROM workspace_materials').pluck().get()
      ).toBe(1);
      expect(
        backupWorkspaceDb.prepare('SELECT COUNT(*) FROM workspace_material_revisions').pluck().get()
      ).toBe(1);
      expect(
        backupWorkspaceDb.prepare('SELECT COUNT(*) FROM thread_material_bindings').pluck().get()
      ).toBe(1);
    } finally {
      backupWorkspaceDb.close();
    }
    expect(verifyDataRootBackupManifest({ backupRoot }).manifest.consistency).toBe(
      'crash-consistent'
    );

    await restoreDataRootBackup({ backupRoot, dataRoot: restoredDataRoot });
    const restoredDb = new Database(join(restoredDataRoot, 'server', 'db', 'core.sqlite'), {
      readonly: true,
    });
    const restoredWorkspaceDb = new Database(workspaceDbPath(restoredDataRoot, workspaceId), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect({
        invitation: restoredWorkspaceDb
          .prepare(authoritySql.invitation)
          .get('inv_00000000-0000-7848-9a05-d8546fadfe1d'),
        memberships: restoredWorkspaceDb.prepare(authoritySql.memberships).all(workspaceId),
        registry: restoredDb.prepare(authoritySql.registry).get(workspaceId),
        tokenMetadata: restoredDb.prepare(authoritySql.tokenMetadata).get(issuedToken.tokenId),
        users: restoredDb.prepare(authoritySql.users).all(),
      }).toEqual(expectedAuthority);
    } finally {
      restoredWorkspaceDb.close();
      restoredDb.close();
    }
    const restoredCoreDb = openCoreDb(restoredDataRoot);
    try {
      expect(
        await verifyOpenKitAccessTokenRecord(restoredCoreDb, issuedToken.secret, {
          channel: 'cli',
          now: new Date('2026-07-06T01:00:00.000Z'),
          source: 'same-deployment-backup-test',
        })
      ).toMatchObject({
        ownerUserId: 'usr_00000000-0000-76cb-b20d-44f52b4392e7',
        tokenId: issuedToken.tokenId,
        workspaceIds: [workspaceId],
      });
    } finally {
      restoredCoreDb.sqlite.close();
    }
  });

  it('restores a verified backup by replacing the target data root', async () => {
    const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-restore-backup-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-restore-target-'));
    const sourceDeploymentId = initializeRestoreSource(backupRoot);
    const originalMarker = readFileSync(join(backupRoot, 'server', 'layout.json'), 'utf8');
    writeFileSync(join(dataRoot, 'stale.txt'), 'stale\n');
    writeColdDataRootBackupManifest({
      backupRoot,
      backupId: testEntityId('drb', 'drbak_restore'),
      sourceDeploymentId,
      startedAt: timestamp,
      completedAt: timestamp,
    });

    const restored = await restoreDataRootBackup({ backupRoot, dataRoot });

    expect(restored.manifest.id).toBe(testEntityId('drb', 'drbak_restore'));
    expect(existsSync(join(dataRoot, 'stale.txt'))).toBe(false);
    expect(readFileSync(join(dataRoot, 'server', 'layout.json'), 'utf8')).toBe(originalMarker);
    expect(existsSync(join(dataRoot, DATA_ROOT_BACKUP_MANIFEST_FILE))).toBe(true);
  });

  describe('stopped restore durability', () => {
    function restorePublicationFixture() {
      const { parent, backupRoot, dataRoot, relativeFile, input } = backupPublicationFixture();
      input.sourceDeploymentId = initializeRestoreSource(dataRoot);
      copyColdDataRoot(input);
      writeColdDataRootBackupManifest(input);
      writeFileSync(join(dataRoot, 'previous.txt'), 'previous bytes\n');
      const stagingRoot = join(parent, 'separate-staging', 'candidate');
      return {
        targetParent: parent,
        stagingParent: dirname(stagingRoot),
        previousRoot: `${dataRoot}.restore-previous`,
        relativeFile,
        input: { backupRoot, dataRoot, stagingRoot },
      };
    }

    function tryFlock(runtimeDir: string) {
      const attempt = spawnSync(
        'flock',
        ['--exclusive', '--nonblock', '--conflict-exit-code', '75', runtimeDir, 'true'],
        { encoding: 'utf8', env: { PATH: process.env.PATH } }
      );
      if (attempt.error) throw attempt.error;
      expect(attempt.stderr).toBe('');
      return attempt.status;
    }

    it('excludes a competing process from the published root before the first parent sync', async () => {
      const { input, previousRoot, targetParent } = restorePublicationFixture();
      const publishedMarker = join(input.dataRoot, 'server', 'layout.json');
      const publishedRuntime = join(input.dataRoot, 'server', 'runtime');
      let observed: { predecessor: number | null; published: number | null } | undefined;
      observeSyncPublication((path) => {
        if (
          path === targetParent &&
          existsSync(publishedMarker) &&
          existsSync(previousRoot) &&
          !observed
        ) {
          mkdirSync(publishedRuntime, { recursive: true });
          observed = {
            predecessor: tryFlock(join(previousRoot, 'server', 'runtime')),
            published: tryFlock(publishedRuntime),
          };
        }
        return false;
      });

      const summary = await runDataRootRestoreCli(
        ['--backup-root', input.backupRoot, '--data-root', input.dataRoot],
        () => {}
      );

      expect(summary.restored).toBe(true);
      expect(observed).toEqual({ predecessor: 75, published: 75 });
    });

    it('completes round three stopped restore under a search-only ancestor', async () => {
      const { input, targetParent, relativeFile } = restorePublicationFixture();
      const ancestor = join(targetParent, 'search-only');
      const dataRoot = join(ancestor, 'existing-parent', 'existing-target');
      mkdirSync(dataRoot, { recursive: true });
      writeFileSync(join(dataRoot, 'previous.txt'), 'previous bytes\n');
      chmodSync(ancestor, 0o111);
      try {
        const events = observeSyncPublication();

        await restoreDataRootBackup({ backupRoot: input.backupRoot, dataRoot });

        expect(readFileSync(join(dataRoot, relativeFile), 'utf8')).toBe('captured bytes\n');
        expect(existsSync(`${dataRoot}.restore-previous`)).toBe(false);
        if (process.getuid?.() !== 0) {
          expect(events.some((event) => event.kind === 'sync' && event.path === ancestor)).toBe(
            false
          );
        }
      } finally {
        chmodSync(ancestor, 0o700);
      }
    });

    it('refuses a round four stopped restore retry until the existing ancestor sync succeeds', () => {
      const { input, targetParent, relativeFile } = restorePublicationFixture();
      const firstAncestor = join(targetParent, 'first');
      const dataRoot = join(firstAncestor, 'second', 'data');
      const args = { backupRoot: input.backupRoot, dataRoot };

      for (const attempt of [1, 2]) {
        const result = runDataRootPublicationAttempt({ ...args, faultParent: targetParent });
        expect(result.status, `Attempt ${attempt}. ${result.stderr}`).toBe(1);
        expect(result.stderr.trim()).toBe('EIO');
        expect(existsSync(firstAncestor)).toBe(true);
        expect(existsSync(dataRoot)).toBe(false);
      }

      const result = runDataRootPublicationAttempt(args);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ restored: true });
      expect(readFileSync(join(dataRoot, relativeFile), 'utf8')).toBe('captured bytes\n');
    });

    describe('round two restore', () => {
      it.each(['default staging', 'distinct staging'] as const)(
        'stops %s before publication if the existing ancestor sync fails',
        async (mode) => {
          const { input, targetParent } = restorePublicationFixture();
          const existingAncestor = join(targetParent, 'existing');
          mkdirSync(existingAncestor);
          const newParent = join(existingAncestor, 'one', 'two');
          const dataRoot = mode === 'default staging' ? join(newParent, 'data') : input.dataRoot;
          const args =
            mode === 'default staging'
              ? { backupRoot: input.backupRoot, dataRoot }
              : { ...input, stagingRoot: join(newParent, 'staging') };
          const events = observeSyncPublication((path) => path === existingAncestor);

          await expect(restoreDataRootBackup(args)).rejects.toBe(publicationSyncFailure);

          expect(events.some((event) => event.kind === 'rename')).toBe(false);
          if (mode === 'default staging') expect(existsSync(dataRoot)).toBe(false);
          else
            expect(readFileSync(join(dataRoot, 'previous.txt'), 'utf8')).toBe('previous bytes\n');
          expect(existsSync(`${dataRoot}.restore-previous`)).toBe(false);
        }
      );

      it('commits predecessor removal before reporting success', async () => {
        const { input, previousRoot, targetParent } = restorePublicationFixture();
        const events = observeSyncPublication();

        await restoreDataRootBackup(input);

        const removalAt = events.findIndex(
          (event) => event.kind === 'remove' && event.path === previousRoot
        );
        expect(removalAt).toBeGreaterThan(0);
        expect(events.slice(removalAt + 1)).toEqual([{ kind: 'sync', path: targetParent }]);
      });

      it('withholds success when the predecessor removal sync is uncertain', async () => {
        const { input, previousRoot, relativeFile, targetParent } = restorePublicationFixture();
        const events = observeSyncPublication(
          (path) =>
            path === targetParent &&
            events.some((event) => event.kind === 'remove' && event.path === previousRoot)
        );

        await expect(restoreDataRootBackup(input)).rejects.toBe(publicationSyncFailure);

        expect(readFileSync(join(input.dataRoot, relativeFile), 'utf8')).toBe('captured bytes\n');
        expect(
          verifyDataRootBackupManifest({ backupRoot: input.backupRoot }).checkedFiles
        ).toContain(relativeFile);
      });
    });

    it('commits the staged tree before moving the predecessor and both parents before cleanup', async () => {
      const { input, previousRoot, relativeFile, stagingParent, targetParent } =
        restorePublicationFixture();
      const events = observeSyncPublication();

      await restoreDataRootBackup(input);

      const stagedFile = join(input.stagingRoot, relativeFile);
      const paths = [
        stagedFile,
        input.stagingRoot,
        previousRoot,
        input.dataRoot,
        targetParent,
        stagingParent,
      ];
      expect(events.filter((event) => paths.includes(event.path))).toEqual([
        { kind: 'sync', path: targetParent },
        { kind: 'remove', path: input.stagingRoot },
        { kind: 'sync', path: stagedFile },
        { kind: 'sync', path: input.stagingRoot },
        { kind: 'sync', path: stagingParent },
        { kind: 'rename', from: input.dataRoot, path: previousRoot },
        { kind: 'sync', path: targetParent },
        { kind: 'rename', from: input.stagingRoot, path: input.dataRoot },
        { kind: 'sync', path: targetParent },
        { kind: 'sync', path: stagingParent },
        { kind: 'remove', path: previousRoot },
        { kind: 'sync', path: targetParent },
      ]);
      expect(readFileSync(join(input.dataRoot, relativeFile), 'utf8')).toBe('captured bytes\n');
      expect(existsSync(previousRoot)).toBe(false);
    });

    it('keeps the target at its original path if staging sync fails', async () => {
      const { input, previousRoot, relativeFile } = restorePublicationFixture();
      const events = observeSyncPublication(
        (path) => path === join(input.stagingRoot, relativeFile)
      );

      await expect(restoreDataRootBackup(input)).rejects.toBe(publicationSyncFailure);

      expect(events.some((event) => event.kind === 'rename')).toBe(false);
      expect(readFileSync(join(input.dataRoot, 'previous.txt'), 'utf8')).toBe('previous bytes\n');
      expect(existsSync(previousRoot)).toBe(false);
    });

    it.each(['predecessor', 'destination', 'staging source'] as const)(
      'keeps both trees on an uncertain %s parent sync',
      async (boundary) => {
        const { input, previousRoot, relativeFile, stagingParent, targetParent } =
          restorePublicationFixture();
        const events = observeSyncPublication((path) => {
          if (boundary === 'staging source') {
            return (
              path === stagingParent &&
              events.some((event) => event.kind === 'rename' && event.path === input.dataRoot)
            );
          }
          if (path !== targetParent || !existsSync(previousRoot)) return false;
          return existsSync(input.dataRoot) === (boundary === 'destination');
        });

        await expect(restoreDataRootBackup(input)).rejects.toBe(publicationSyncFailure);

        const candidate = boundary === 'predecessor' ? input.stagingRoot : input.dataRoot;
        expect(readFileSync(join(candidate, relativeFile), 'utf8')).toBe('captured bytes\n');
        expect(readFileSync(join(previousRoot, 'previous.txt'), 'utf8')).toBe('previous bytes\n');
        await expect(restoreDataRootBackup(input)).rejects.toThrow(/recovery is required/i);
        expect(readFileSync(join(candidate, relativeFile), 'utf8')).toBe('captured bytes\n');
        expect(readFileSync(join(previousRoot, 'previous.txt'), 'utf8')).toBe('previous bytes\n');
      }
    );
  });

  it('rejects restore from a backup that does not verify', async () => {
    const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-restore-bad-backup-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-restore-target-'));
    mkdirSync(join(backupRoot, 'server'), { recursive: true });
    writeFileSync(join(backupRoot, 'server', 'layout.json'), '{"layoutVersion":1}\n');
    writeFileSync(join(dataRoot, 'kept.txt'), 'kept\n');
    writeColdDataRootBackupManifest({
      backupRoot,
      backupId: testEntityId('drb', 'drbak_restore'),
      sourceDeploymentId: 'dep_00000000-0000-7562-9a88-afe7e367ea27',
      startedAt: timestamp,
      completedAt: timestamp,
    });
    writeFileSync(join(backupRoot, 'server', 'layout.json'), '{"layoutVersion":2}\n');

    await expect(
      Promise.resolve().then(() => restoreDataRootBackup({ backupRoot, dataRoot }))
    ).rejects.toThrow('Digest mismatch for backup file server/layout.json');
    expect(readFileSync(join(dataRoot, 'kept.txt'), 'utf8')).toBe('kept\n');
  });

  it('rejects restore staging inside the backup root', async () => {
    const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-restore-backup-'));
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-restore-target-'));
    mkdirSync(join(backupRoot, 'server'), { recursive: true });
    writeFileSync(join(backupRoot, 'server', 'layout.json'), '{"layoutVersion":1}\n');
    writeColdDataRootBackupManifest({
      backupRoot,
      backupId: testEntityId('drb', 'drbak_restore'),
      sourceDeploymentId: 'dep_00000000-0000-7562-9a88-afe7e367ea27',
      startedAt: timestamp,
      completedAt: timestamp,
    });

    await expect(
      Promise.resolve().then(() =>
        restoreDataRootBackup({
          backupRoot,
          dataRoot,
          stagingRoot: join(backupRoot, '.restore-staging'),
        })
      )
    ).rejects.toThrow('Restore staging root must be outside the backup root.');
  });

  // Directory aliases are the subject of every case; Windows link creation needs extra privileges.
  describe.skipIf(process.platform === 'win32')('restore path matrix', () => {
    /** Records every entry under a fixture so a refusal can show that it changed nothing. */
    function fixtureTree(root: string): Record<string, string> {
      const tree: Record<string, string> = {};
      const visit = (path: string) => {
        const stat = lstatSync(path);
        const key = relative(root, path);
        if (stat.isSymbolicLink()) tree[key] = `link ${readlinkSync(path)}`;
        else if (stat.isFile())
          tree[key] = createHash('sha256').update(readFileSync(path)).digest('hex');
        else {
          tree[key] = 'directory';
          for (const name of readdirSync(path)) visit(join(path, name));
        }
      };
      visit(root);
      return tree;
    }

    /** Paths for one restore path-form case. Parent components stay unnormalized. */
    interface RestorePathCase {
      parent: string;
      backupRoot: string;
      dataRoot: string;
      staging: string;
      link: (target: string, path: string) => string;
    }
    const raw = (...parts: string[]) => parts.join(sep);
    const sourceInStaging = 'Backup root must be outside the restore staging root.';
    const restorePathForms: Record<
      string,
      (
        c: RestorePathCase
      ) => [source: string, stagingRoot: string | undefined, refusal: string, target?: string]
    > = {
      direct: (c) => [c.backupRoot, c.backupRoot, sourceInStaging],
      alias: (c) => [
        c.link(c.backupRoot, join(c.parent, 'backup-alias')),
        dirname(c.backupRoot),
        sourceInStaging,
      ],
      'alias/..': (c) => [
        raw(c.link(c.backupRoot, join(c.parent, 'backup-alias')), '..', 'backup'),
        dirname(c.backupRoot),
        sourceInStaging,
      ],
      'nested alias': (c) => [
        c.backupRoot,
        join(
          c.link(
            c.link(c.backupRoot, join(c.parent, 'backup-alias')),
            join(c.parent, 'nested-alias')
          ),
          'files'
        ),
        'Restore staging root must be outside the backup root.',
      ],
      relative: (c) => [
        relative(process.cwd(), c.backupRoot),
        dirname(c.backupRoot),
        sourceInStaging,
      ],
      'trailing slash': (c) => [
        `${c.backupRoot}${sep}`,
        `${dirname(c.backupRoot)}${sep}`,
        sourceInStaging,
      ],
      'staged alias/.. with disjoint destinations': (c) => {
        const subdirectory = join(dirname(c.backupRoot), 'subdir');
        mkdirSync(subdirectory);
        const alias = c.link(subdirectory, join(c.staging, 'source'));
        return [raw(alias, '..', '..', 'external', 'backup'), c.staging, sourceInStaging];
      },
      'staged alias': (c) => [
        join(c.link(dirname(c.backupRoot), join(c.staging, 'source')), 'backup'),
        c.staging,
        sourceInStaging,
      ],
      'outside alias to a staged alias': (c) => {
        const staged = c.link(dirname(c.backupRoot), join(c.staging, 'source'));
        return [
          join(c.link(staged, join(c.parent, 'outside-source')), 'backup'),
          c.staging,
          sourceInStaging,
        ];
      },
      'relative from inside staging': (c) => {
        const cwd = process.cwd();
        onTestFinished(() => process.chdir(cwd));
        process.chdir(c.staging);
        return [raw('..', 'external', 'backup'), c.staging, sourceInStaging];
      },
      'target alias/..': (c) => {
        const subdirectory = join(dirname(c.backupRoot), 'subdir');
        mkdirSync(subdirectory);
        const alias = c.link(subdirectory, join(c.dataRoot, 'source'));
        return [
          raw(alias, '..', '..', 'external', 'backup'),
          undefined,
          'Backup root must be outside the target data root.',
        ];
      },
      'staging through a target alias': (c) => [
        c.backupRoot,
        join(c.link(c.dataRoot, join(c.parent, 'data-alias')), 'files'),
        'Restore staging root must be separate from the target data root.',
      ],
      'staging inside the predecessor': (c) => [
        c.backupRoot,
        join(`${c.dataRoot}.restore-previous`, 'stage'),
        'Restore staging root must be separate from the predecessor root.',
      ],
      'target through staging/..': (c) => [
        c.backupRoot,
        c.staging,
        'Target data root lookup must not pass through the restore staging root.',
        raw(c.staging, '..', 'data'),
      ],
      'target through target/..': (c) => [
        c.backupRoot,
        undefined,
        'Target data root lookup must not pass through the target data root.',
        raw(c.dataRoot, '..', 'data'),
      ],
    };

    for (const [pathForm, selectPaths] of Object.entries(restorePathForms)) {
      it(`refuses ${pathForm} before changing any path`, async () => {
        const { parent, input, backupRoot, dataRoot } = backupPublicationFixture();
        input.sourceDeploymentId = initializeRestoreSource(dataRoot);
        await captureBackup('cold', input);
        const staging = join(parent, 'staging');
        mkdirSync(staging);
        writeFileSync(join(staging, 'marker.txt'), 'staging bytes\n');
        const link = (target: string, alias: string) => {
          symlinkSync(target, alias, 'dir');
          return alias;
        };
        const [source, stagingRoot, refusal, target = dataRoot] = selectPaths({
          parent,
          backupRoot,
          dataRoot,
          staging,
          link,
        });
        const physicalBackup = realpathSync.native(backupRoot);
        const physicalTarget = realpathSync.native(dataRoot);
        expect(realpathSync.native(source)).toBe(physicalBackup);
        expect(realpathSync.native(target)).toBe(physicalTarget);
        const before = fixtureTree(parent);

        const argv = ['--backup-root', source, '--data-root', target];
        if (stagingRoot) argv.push('--staging-root', stagingRoot);
        await expect(runDataRootRestoreCli(argv, () => {})).rejects.toThrow(refusal);
        expect(fixtureTree(parent)).toEqual(before);
        expect(realpathSync.native(source)).toBe(physicalBackup);
        expect(realpathSync.native(target)).toBe(physicalTarget);
      });
    }
  });

  it('preserves immutable Light App snapshots through hot backup and restore', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-hot-snapshot-'));
    const dataRoot = join(root, 'source');
    const backupRoot = join(root, 'backup');
    const restoredRoot = join(root, 'restored');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(dataRoot, 'server'), { recursive: true });
    writeFileSync(
      join(dataRoot, 'server', 'layout.json'),
      `${JSON.stringify({ schemaVersion: 1, layoutVersion: 1, deploymentId: testEntityId('dep', 'snapshot_backup') })}\n`
    );
    const store = await createDemoStore({ dataRoot });
    const context = {
      dataRoot,
      store,
      inflightCommands: new WeakMap(),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      actor: { kind: 'user' as const, id: LOCAL_USER_ID },
      requestId: randomUUID(),
    };
    const schema: LightAppSchemaInput = {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Snapshot notes',
      purpose: 'Local notes.',
      collections: [
        {
          name: 'notes',
          type: 'base',
          description: 'Notes.',
          fields: [
            { name: 'key', type: 'text', required: false, description: 'Retained key.' },
            { name: 'note', type: 'text', required: false, description: 'Retained note.' },
          ],
          indexes: [],
        },
      ],
    };
    const app = await createLightApp(context, schema);
    const record = await createRecord(
      { ...context, requestId: randomUUID() },
      app.appId,
      'notes',
      app.schemaRevision,
      { note: 'Before migration' }
    );
    const { appId: _appId, schemaRevision: _schemaRevision, ...next } = app.schema!;
    next.collections[0]!.fields = next.collections[0]!.fields.filter(
      (field) => field.name !== 'note'
    );
    const changed = await updateLightAppSchema(
      { ...context, requestId: randomUUID() },
      app.appId,
      app.appRevision,
      app.schemaRevision,
      next
    );
    const snapshot = listLightAppSnapshots(dataRoot, context.workspaceId, app.appId).snapshots[0]!;
    await writeHotDataRootBackup({
      dataRoot,
      backupRoot,
      backupId: testEntityId('drb', 'snapshot_backup'),
      sourceDeploymentId: testEntityId('dep', 'snapshot_backup'),
      startedAt: timestamp,
      completedAt: timestamp,
    });
    await restoreDataRootBackup({ backupRoot, dataRoot: restoredRoot });
    const restoredContext = {
      ...context,
      dataRoot: restoredRoot,
      store: new FsStore({ dataRoot: restoredRoot }),
      requestId: randomUUID(),
    };
    const restored = await rollbackLightAppSnapshot(
      restoredContext,
      app.appId,
      changed.appRevision,
      snapshot.snapshotId
    );
    expect(
      getRecord(
        restoredRoot,
        context.workspaceId,
        app.appId,
        'notes',
        record.id,
        restored.schemaRevision
      ).data.note
    ).toBe('Before migration');
  });

  it('verifies captured Light App definition bytes against the app database', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-light-app-source-'));
    const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-data-root-light-app-backup-'));
    mkdirSync(join(dataRoot, 'server', 'db'), { recursive: true });
    writeFileSync(
      join(dataRoot, 'server', 'layout.json'),
      `${JSON.stringify({ schemaVersion: 1, layoutVersion: 1, deploymentId: testEntityId('dep', 'deployment_backup_test') })}\n`
    );
    const store = await createDemoStore({ dataRoot });
    const schema: LightAppSchemaInput = {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Membership CRM map',
      purpose: 'Local membership-to-CRM mappings.',
      collections: [
        {
          name: 'mappings',
          type: 'base',
          description: 'Mappings.',
          fields: [
            {
              name: 'membership_id',
              type: 'text',
              required: true,
              description: 'Membership id.',
            },
            {
              name: 'active',
              type: 'bool',
              required: true,
              description: 'Whether the mapping is active.',
            },
          ],
          indexes: [],
        },
      ],
    };
    await createLightApp(
      {
        store,
        inflightCommands: new WeakMap(),
        dataRoot,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestId: randomUUID(),
      },
      schema
    );
    const verified = await writeHotDataRootBackup({
      dataRoot,
      backupRoot,
      backupId: testEntityId('drb', 'drbak_light_app'),
      sourceDeploymentId: testEntityId('dep', 'deployment_backup_test'),
      startedAt: timestamp,
      completedAt: '2026-09-09T00:00:01.000Z',
    });
    expect(
      verified.checkedFiles.some(
        (path) => path.includes('/light-apps/') && path.endsWith('/data.sqlite')
      )
    ).toBe(true);
    expect(
      verified.checkedFiles.some(
        (path) => path.includes('/light-apps/') && path.includes('/definitions/')
      )
    ).toBe(true);
    const appDirs = readdirSync(
      join(backupRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001', 'light-apps')
    );
    rmSync(
      join(
        backupRoot,
        'workspaces',
        'ws_00000000-0000-7000-8000-000000000001',
        'light-apps',
        appDirs[0]!,
        'definitions'
      ),
      {
        recursive: true,
        force: true,
      }
    );
    expect(() => verifyDataRootBackupManifest({ backupRoot })).toThrow(/definition/i);
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
