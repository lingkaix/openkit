// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { measureCanonicalFileAsync } from '@openkit/storage';
import { afterEach, expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import {
  DATA_ROOT_BACKUP_MANIFEST_FILE,
  sealDataRootBackup,
  summarizeDataRootBackups,
  verifyDataRootBackup,
} from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { prepareDatabases } from './boot-preparation.js';

const directory = 'server/extensions/channels';
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function stoppedDeployment() {
  const root = await mkdtemp(join(tmpdir(), 'channel-backup-'));
  roots.push(root);
  const dataRoot = join(root, 'data');
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  const backupId = allocateEntityId('drb');
  return { dataRoot, backupId, backupRoot: join(`${dataRoot}.backups`, backupId) };
}

it('leaves the entire Channel directory out of a stopped copy, but keeps its neighbours (A-STO-123)', async () => {
  const { dataRoot, backupRoot, backupId } = await stoppedDeployment();
  for (const name of [directory, `${directory}-other`]) {
    await mkdir(join(dataRoot, name, 'nested'), { recursive: true });
    await writeFile(join(dataRoot, name, 'nested', 'state'), 'retained');
  }
  const captured = await captureDataRoot({ dataRoot, backupRoot, earlier: null, isHeld: true });
  expect(captured.directories.has(directory)).toBe(false);
  expect((await readdir(backupRoot, { recursive: true })).includes(directory)).toBe(false);
  const { checkedFiles } = await sealDataRootBackup({
    backupRoot,
    backupId,
    startedAt: new Date().toISOString(),
    captured,
  });
  expect(checkedFiles.some((path) => path.startsWith(`${directory}/`))).toBe(false);
  expect(checkedFiles).toContain(`${directory}-other/nested/state`);
  expect(checkedFiles).toContain('server/extensions/nanohost/state.sqlite');
  expect((await verifyDataRootBackup(backupRoot)).checkedFiles).toEqual(checkedFiles);
});

it.each(['hot', 'cold'] as const)(
  'refuses a %s backup with correctly inventoried Channel files (A-STO-123)',
  async (backupMode) => {
    const { dataRoot, backupRoot, backupId } = await stoppedDeployment();
    const captured = await captureDataRoot({ dataRoot, backupRoot, earlier: null, isHeld: true });
    const { manifest } = await sealDataRootBackup({
      backupRoot,
      backupId,
      startedAt: new Date().toISOString(),
      captured,
    });
    // Model an earlier writer: both the file and the updated inventory have their correct digests.
    const path = `${directory}/messages.jsonl`;
    await mkdir(join(backupRoot, directory), { recursive: true });
    await writeFile(join(backupRoot, path), '');
    const { byteLength: bytes, contentDigest: digest } = await measureCanonicalFileAsync(
      join(backupRoot, path)
    );
    const contentInventory = [...manifest.contentInventory, { bytes, digest, path }];
    const contentDigest = `sha256:${createHash('sha256').update(JSON.stringify(contentInventory)).digest('hex')}`;
    await writeFile(
      join(backupRoot, DATA_ROOT_BACKUP_MANIFEST_FILE),
      JSON.stringify({
        ...manifest,
        backupMode,
        consistency: backupMode === 'hot' ? 'crash-consistent' : 'clean',
        contentInventory,
        contentDigest,
      })
    );
    await expect(verifyDataRootBackup(backupRoot)).rejects.toThrow('Channel');
    await expect(restoreDataRootBackup({ backupRoot, dataRoot })).rejects.toThrow('Channel');
    expect(await summarizeDataRootBackups(dataRoot, manifest.sourceDeploymentId)).toEqual({
      latestBackupAt: null,
      unreadableNewerCount: 1,
    });
  }
);
