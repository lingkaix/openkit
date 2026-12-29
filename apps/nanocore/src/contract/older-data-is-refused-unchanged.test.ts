// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertEarlierReleaseRootRefused } from '../config/boot-config.js';
import { disposeCores, ok, runRestoreCommand, startCore } from '../test-support/core-process.js';

/**
 * Data Roots that the named releases wrote themselves, in local mode on an empty directory.
 * Their public operations created one Workspace, one Thread and one Material before an ordinary stop.
 * The archives leave out the logs and the sample hooks of Git.
 */
const ARCHIVES = fileURLToPath(new URL('../test-support/older-data-roots/', import.meta.url));

/** Every directory, symlink target, and regular-file digest under one directory. */
async function digests(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const rel = path.slice(root.length);
    if (entry.isDirectory()) {
      files[rel] = 'directory';
    } else if (entry.isSymbolicLink()) {
      files[rel] = `symlink:${await readlink(path)}`;
    } else if (entry.isFile()) {
      files[rel] = `file:${createHash('sha256')
        .update(await readFile(path))
        .digest('hex')}`;
    }
  }
  return files;
}

function assertEarlierReleaseRootRefusal(message: string): void {
  expect(message).toMatch(/This Data Root comes from an earlier release/i);
  expect(message).toMatch(/fresh install only/i);
  expect(message).toMatch(/Nothing was changed/i);
  expect(message).toMatch(/whole-Server backup made by this release/i);
}

function assertEarlierReleaseBackupRefusal(message: string): void {
  expect(message).toMatch(/This whole-Server backup comes from an earlier release/i);
  expect(message).toMatch(/fresh install only/i);
  expect(message).toMatch(/Nothing was changed/i);
  expect(message).toMatch(/restore only a whole-Server backup made by this release/i);
}

describe('a Data Root that an older release wrote', () => {
  let parent: string;

  beforeAll(async () => {
    parent = await mkdtemp(join(tmpdir(), 'openkit-older-data-'));
  });

  afterAll(async () => {
    await disposeCores();
    await rm(parent, { recursive: true, force: true });
  });

  it.each(['v0.1.1', 'v0.2.0-rc.4'])(
    'is refused at the start and keeps every byte, for %s',
    async (release) => {
      const dataRoot = join(parent, release);
      await mkdir(dataRoot);
      await promisify(execFile)('tar', [
        '-xzf',
        join(ARCHIVES, `${release}.tar.gz`),
        '-C',
        dataRoot,
      ]);
      const before = await digests(dataRoot);
      expect(Object.keys(before)).toContain('/config/server.jsonc');
      expect(Object.keys(before)).toContain('/server/db/core.sqlite');

      const bootErr = await startCore({
        dataRoot,
        env: { OPENKIT_CORE_MODE: '' },
      }).catch((error: unknown) => error);
      expect(bootErr).toBeInstanceOf(Error);
      assertEarlierReleaseRootRefusal((bootErr as Error).message);
      expect(await digests(dataRoot)).toEqual(before);
    }
  );

  it.each(['v0.1.1', 'v0.2.0-rc.4'])(
    'is still refused by the Core database baseline when config/server.jsonc is absent and keeps every byte, for %s',
    async (release) => {
      // A-EVO-26, A-EVO-27
      const dataRoot = join(parent, `${release}-no-server-jsonc`);
      await mkdir(dataRoot);
      await promisify(execFile)('tar', [
        '-xzf',
        join(ARCHIVES, `${release}.tar.gz`),
        '-C',
        dataRoot,
      ]);
      await rm(join(dataRoot, 'config', 'server.jsonc'));
      const before = await digests(dataRoot);
      expect(Object.keys(before)).toContain('/server/db/core.sqlite');

      const bootErr = await startCore({ dataRoot }).catch((error: unknown) => error);
      expect(bootErr).toBeInstanceOf(Error);
      expect((bootErr as Error).message).toContain('cannot open the Core database');
      expect((bootErr as Error).message).toContain('database was not changed');
      expect((bootErr as Error).message).toContain('0.1.x');
      expect((bootErr as Error).message).toContain('empty Data Root');
      expect((bootErr as Error).message).toContain('may be damaged');
      expect(await digests(dataRoot)).toEqual(before);
    }
  );

  it('refuses an RC8 earlier-release Data Root plainly at startup with every byte unchanged', async () => {
    const source = join(parent, 'rc8-root-source');
    const dataRoot = join(parent, 'rc8-root');
    await mkdir(source);
    await promisify(execFile)('tar', ['-xzf', join(ARCHIVES, 'restore-rc8.tar.gz'), '-C', source]);
    await cp(source, dataRoot, {
      recursive: true,
      filter: (path) => path !== join(source, 'openkit-data-root-backup.json'),
    });
    const before = await digests(dataRoot);
    expect(Object.keys(before)).toContain('/config/server.jsonc');
    expect(Object.keys(before)).toContain('/server/db/core.sqlite');

    const bootErr = await startCore({
      dataRoot,
      env: { OPENKIT_CORE_MODE: '' },
    }).catch((error: unknown) => error);
    expect(bootErr).toBeInstanceOf(Error);
    assertEarlierReleaseRootRefusal((bootErr as Error).message);
    expect(await digests(dataRoot)).toEqual(before);
  });

  it('refuses an earlier-release whole-Server backup plainly before any replacement, keeping both destination and backup bytes unchanged', async () => {
    const backupRoot = join(parent, 'rc8-backup');
    const destinationRoot = join(parent, 'current-destination');
    await mkdir(backupRoot);
    await promisify(execFile)('tar', [
      '-xzf',
      join(ARCHIVES, 'restore-rc8.tar.gz'),
      '-C',
      backupRoot,
    ]);
    const backupBefore = await digests(backupRoot);
    expect(Object.keys(backupBefore)).toContain('/openkit-data-root-backup.json');
    expect(Object.keys(backupBefore)).toContain('/config/server.jsonc');

    // Seed a live current-shape destination root with real state before stopping and attempting restore.
    const live = await startCore({ dataRoot: destinationRoot });
    let workspaceId: string;
    try {
      workspaceId = ok(await live.call('workspace.create', { name: 'Current Destination WS' }))
        .id as string;
    } finally {
      expect(await live.stop()).toBe(0);
    }
    const destinationBefore = await digests(destinationRoot);

    let ownerRefusal: unknown;
    try {
      assertEarlierReleaseRootRefused(backupRoot, 'backup');
    } catch (error) {
      ownerRefusal = error;
    }
    expect(ownerRefusal).toMatchObject({
      status: 409,
      code: 'unconverted_root_requires_stopped_conversion',
    });
    assertEarlierReleaseBackupRefusal((ownerRefusal as Error).message);

    const refused = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      destinationRoot
    );
    expect(refused.code).not.toBe(0);
    assertEarlierReleaseBackupRefusal(refused.output);
    expect(await digests(destinationRoot)).toEqual(destinationBefore);
    expect(await digests(backupRoot)).toEqual(backupBefore);

    // Destination root still boots intact with its original Workspace untouched.
    const reopened = await startCore({ dataRoot: destinationRoot });
    try {
      const listed = ok(await reopened.call('workspace.list', {})).items as Array<{
        readonly workspace: { readonly id: string; readonly name: string };
      }>;
      expect(listed.some((item) => item.workspace.id === workspaceId)).toBe(true);
    } finally {
      expect(await reopened.stop()).toBe(0);
    }
  });

  it('refuses an earlier-release whole-Server backup without creating server/runtime or replacing a stale lock', async () => {
    const backupRoot = join(parent, 'rc8-backup-unchanged-lock');
    await mkdir(backupRoot);
    await promisify(execFile)('tar', [
      '-xzf',
      join(ARCHIVES, 'restore-rc8.tar.gz'),
      '-C',
      backupRoot,
    ]);
    const backupBefore = await digests(backupRoot);

    // 1. Existing target root without server/runtime stays empty (no server/runtime created).
    const emptyTarget = join(parent, 'empty-destination-no-runtime');
    await mkdir(emptyTarget);
    const emptyBefore = await digests(emptyTarget);
    const refusedEmpty = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      emptyTarget
    );
    expect(refusedEmpty.code).not.toBe(0);
    assertEarlierReleaseBackupRefusal(refusedEmpty.output);
    expect(await digests(emptyTarget)).toEqual(emptyBefore);

    // 2. Nonexistent target root is not created.
    const missingTarget = join(parent, 'missing-destination-no-runtime');
    const refusedMissing = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      missingTarget
    );
    expect(refusedMissing.code).not.toBe(0);
    assertEarlierReleaseBackupRefusal(refusedMissing.output);
    expect(existsSync(missingTarget)).toBe(false);

    // 3. Stopped target root with a stale nanocore.lock keeps the stale lock bytes untouched.
    const staleTarget = join(parent, 'stale-lock-destination');
    const live = await startCore({ dataRoot: staleTarget });
    expect(await live.stop()).toBe(0);
    const staleLockPath = join(staleTarget, 'server', 'runtime', 'nanocore.lock');
    await writeFile(
      staleLockPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          bootId: 'stale-boot-id',
          pid: 999_999,
          hostname: 'stale-host',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        null,
        2
      )}\n`,
      'utf8'
    );
    const staleBefore = await digests(staleTarget);
    const refusedStale = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      staleTarget
    );
    expect(refusedStale.code).not.toBe(0);
    assertEarlierReleaseBackupRefusal(refusedStale.output);
    expect(await digests(staleTarget)).toEqual(staleBefore);
    expect(await digests(backupRoot)).toEqual(backupBefore);
  });
});
