import type { SpawnSyncOptions } from 'node:child_process';
import {
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  acquireDataRootLock,
  type DataRootLock,
  DataRootLockError,
  dataRootLockPath,
} from '../bootstrap/lock.js';
import { runDataRootPublicationAttempt } from '../test-support/sync-publication.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { restoreDataRootBackup, writeColdDataRootBackupManifest } from './data-root-backup.js';
import { runDataRootRestoreCli } from './data-root-restore-cli.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';

const hooks = vi.hoisted(() => ({
  beforeFlock: undefined as ((fd: number) => void) | undefined,
  holderWritePaths: [] as string[],
}));

vi.mock('node:child_process', async (load) => {
  const actual = await load<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync(command: string, args: string[], options: SpawnSyncOptions) {
      if (
        command === 'flock' &&
        Array.isArray(options.stdio) &&
        typeof options.stdio[3] === 'number'
      ) {
        const hook = hooks.beforeFlock;
        hooks.beforeFlock = undefined;
        hook?.(options.stdio[3]);
      }
      return actual.spawnSync(command, args, options);
    },
  };
});

vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync(...args: Parameters<typeof actual.writeFileSync>) {
      const [path] = args;
      if (typeof path === 'string' && path.endsWith('/nanocore.lock')) {
        hooks.holderWritePaths.push(path);
      }
      return actual.writeFileSync(...args);
    },
  };
});

function release(lock: DataRootLock | undefined) {
  try {
    lock?.release();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function currentHolder(path: string) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).bootId : null;
}

function observeRefusal(dataRoot: string) {
  try {
    release(acquireDataRootLock(dataRoot, { bootId: 'unexpected-third-holder' }));
    return { conflict: false, holder: null };
  } catch (error) {
    if (!(error instanceof DataRootLockError)) throw error;
    return { conflict: true, holder: error.holder };
  }
}

function restoreFixture() {
  const parent = mkdtempSync(join(tmpdir(), 'openkit-lock-lifetime-'));
  onTestFinished(async () => {
    hooks.beforeFlock = undefined;
    await shutdownControlStoreWorkerClient();
    rmSync(parent, { recursive: true, force: true });
  });
  const dataRoot = join(parent, 'target');
  const backupRoot = join(parent, 'backup');
  const core = openCoreDb(backupRoot);
  try {
    applyMigrations(core);
  } finally {
    core.sqlite.close();
  }
  writeColdDataRootBackupManifest({
    backupRoot,
    backupId: 'drb_0190f4c8-0000-7000-8000-000000000013',
    sourceDeploymentId: readDataRootLayoutMarker(backupRoot).deploymentId,
    startedAt: '2026-07-06T00:00:00.000Z',
    completedAt: '2026-07-06T00:00:00.000Z',
  });
  return { dataRoot, backupRoot, args: ['--backup-root', backupRoot, '--data-root', dataRoot] };
}

it('lock release treats heartbeat time as mutable holder metadata', () => {
  vi.useFakeTimers();
  const parent = mkdtempSync(join(tmpdir(), 'openkit-lock-lifetime-heartbeat-'));
  const dataRoot = join(parent, 'target');
  const lockPath = dataRootLockPath(dataRoot);
  mkdirSync(dirname(lockPath), { recursive: true });
  let nowMs = Date.parse('2026-07-06T00:00:00.000Z');
  let lock: DataRootLock | undefined;
  try {
    lock = acquireDataRootLock(dataRoot, {
      bootId: 'heartbeat-holder',
      now: () => new Date(nowMs).toISOString(),
    });
    nowMs += 5_000;
    vi.advanceTimersByTime(5_000);
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({
      bootId: 'heartbeat-holder',
      updatedAt: '2026-07-06T00:00:05.000Z',
    });
    lock.release();
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    release(lock);
    vi.useRealTimers();
    rmSync(parent, { recursive: true, force: true });
  }
});

it('writes holder metadata through the runtime directory path', () => {
  hooks.holderWritePaths.length = 0;
  const parent = mkdtempSync(join(tmpdir(), 'openkit-lock-runtime-path-'));
  const dataRoot = join(parent, 'target');
  const lockPath = dataRootLockPath(dataRoot);
  mkdirSync(dirname(lockPath), { recursive: true });
  let lock: DataRootLock | undefined;
  try {
    lock = acquireDataRootLock(dataRoot, { bootId: 'runtime-path-holder' });
    expect(hooks.holderWritePaths).toContain(lockPath);
    for (const path of hooks.holderWritePaths) {
      expect(path.startsWith(`${dirname(lockPath)}/`)).toBe(true);
    }
  } finally {
    release(lock);
    hooks.holderWritePaths.length = 0;
    rmSync(parent, { recursive: true, force: true });
  }
});

it('restore refuses an obsolete pre-publication descriptor and preserves the live writer', async () => {
  const { dataRoot, backupRoot, args } = restoreFixture();
  const lockPath = dataRootLockPath(dataRoot);
  const liveFile = join(dataRoot, 'live-writer.txt');
  let liveLock: DataRootLock | undefined;
  function publishAndStart() {
    const publication = runDataRootPublicationAttempt({ dataRoot, backupRoot });
    expect(publication.status, publication.stderr).toBe(0);
    mkdirSync(dirname(lockPath), { recursive: true });
    liveLock = acquireDataRootLock(dataRoot, { bootId: 'current-live-holder' });
    writeFileSync(liveFile, 'current writer bytes\n');
  }
  hooks.beforeFlock = (fd) => {
    publishAndStart();
    expect(fstatSync(fd).ino).not.toBe(statSync(dirname(lockPath)).ino);
  };
  try {
    const outcome = await runDataRootRestoreCli(args, () => {}).then(
      (summary) => ({ restored: summary.restored }),
      (error: unknown) => ({ refused: String(error) })
    );
    expect(liveLock).toBeDefined();
    expect(existsSync(liveFile)).toBe(true);
    expect(outcome).toHaveProperty('refused');
  } finally {
    release(liveLock);
  }
});

it('lock acquisition refuses an obsolete descriptor with a live holder', () => {
  const { dataRoot, backupRoot } = restoreFixture();
  const lockPath = dataRootLockPath(dataRoot);
  mkdirSync(dirname(lockPath), { recursive: true });
  let liveLock: DataRootLock | undefined;
  let obsoleteLock: DataRootLock | undefined;
  hooks.beforeFlock = (fd) => {
    const publication = runDataRootPublicationAttempt({ dataRoot, backupRoot });
    expect(publication.status, publication.stderr).toBe(0);
    mkdirSync(dirname(lockPath), { recursive: true });
    expect(fstatSync(fd).ino).not.toBe(statSync(dirname(lockPath)).ino);
    liveLock = acquireDataRootLock(dataRoot, { bootId: 'current-live-holder' });
  };
  try {
    try {
      obsoleteLock = acquireDataRootLock(dataRoot, { bootId: 'obsolete-holder' });
    } catch (error) {
      if (!(error instanceof DataRootLockError)) throw error;
    }
    expect(liveLock).toBeDefined();
    expect(obsoleteLock).toBeUndefined();
    expect(currentHolder(lockPath)).toBe('current-live-holder');
  } finally {
    release(obsoleteLock);
    release(liveLock);
  }
});

it('restore cleanup preserves a successor holder diagnostic', async () => {
  const { dataRoot, args } = restoreFixture();
  const lockPath = dataRootLockPath(dataRoot);
  let liveLock: DataRootLock | undefined;
  try {
    await runDataRootRestoreCli(args, () => {
      mkdirSync(dirname(lockPath), { recursive: true });
      liveLock = acquireDataRootLock(dataRoot, { bootId: 'successor-live-holder' });
      expect(currentHolder(lockPath)).toBe('successor-live-holder');
    });
    expect(liveLock).toBeDefined();
    const after = observeRefusal(dataRoot);
    expect(after.conflict).toBe(true);
    expect(after.holder).toMatchObject({ bootId: 'successor-live-holder' });
  } finally {
    release(liveLock);
  }
});

it('lock release preserves a successor record after root replacement', async () => {
  const { dataRoot, backupRoot } = restoreFixture();
  const lockPath = dataRootLockPath(dataRoot);
  mkdirSync(dirname(lockPath), { recursive: true });
  const previousInode = statSync(dirname(lockPath)).ino;
  const previousLock = acquireDataRootLock(dataRoot, { bootId: 'predecessor-holder' });
  let liveLock: DataRootLock | undefined;
  try {
    await restoreDataRootBackup({ dataRoot, backupRoot });
    mkdirSync(dirname(lockPath), { recursive: true });
    expect(statSync(dirname(lockPath)).ino).not.toBe(previousInode);
    liveLock = acquireDataRootLock(dataRoot, { bootId: 'successor-live-holder' });
    expect(currentHolder(lockPath)).toBe('successor-live-holder');
    release(previousLock);
    const after = observeRefusal(dataRoot);
    expect(after.conflict).toBe(true);
    expect(after.holder).toMatchObject({ bootId: 'successor-live-holder' });
  } finally {
    release(previousLock);
    release(liveLock);
  }
});
