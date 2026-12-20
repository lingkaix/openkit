import fs, { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../control-store-worker-client.js';
import { FileStorageAdmission, type FileWriteCapacity } from './file-admission.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  return { promise, release };
}

function bytesOf(stagingBytes: bigint): FileWriteCapacity {
  return {
    stagingBytes,
    extractionBytes: 0n,
    derivativeBytes: 0n,
    publicationBytes: 0n,
  };
}

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe('A-STO-16 live policy bindings and conservative sibling classification', () => {
  it('R1 A2: applies an unused strong root reserve immediately without boot-time synchronous probes', async () => {
    const base = tempRoot('mt06-r1-a2-');
    const weakRoot = join(base, 'weak');
    const strongRoot = join(base, 'strong');
    mkdirSync(weakRoot);
    mkdirSync(strongRoot);

    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const statfsSyncSpy = vi.spyOn(fs, 'statfsSync');
    syncBuiltinESMExports();

    const source = () => 100n;
    const weak = new FileStorageAdmission(weakRoot, () => 0n, source);
    const strong = new FileStorageAdmission(strongRoot, () => 80n, source);
    const client = getControlStoreWorkerClient();
    client.setFileStorageAdmission(weakRoot, weak);
    client.setFileStorageAdmission(strongRoot, strong);

    // Zero synchronous filesystem probes at construction or binding time.
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(statfsSyncSpy).not.toHaveBeenCalled();

    // Weak root must refuse 60 of 100 even though strong root has never reserved anything.
    await expect(weak.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(statfsSyncSpy).not.toHaveBeenCalled();

    // Strong root reference kept alive through assertion.
    expect(client.getFileStorageAdmission(strongRoot)).toBe(strong);
  });

  it('R2 A2: applies a late stronger binding added while weak request sample is in flight', async () => {
    const base = tempRoot('mt06-r2-a2-');
    const weakRoot = join(base, 'weak');
    const lateStrongRoot = join(base, 'late-strong');
    mkdirSync(weakRoot);
    mkdirSync(lateStrongRoot);

    const sampling = gate();
    const resumeSample = gate();
    const source = async (): Promise<bigint> => {
      sampling.release();
      await resumeSample.promise;
      return 100n;
    };

    const weak = new FileStorageAdmission(weakRoot, () => 0n, source);
    const pending = weak.reserveAsync(bytesOf(60n));
    await sampling.promise;

    // Bind a new stronger root while weak's free-space read is in flight.
    const lateStrong = new FileStorageAdmission(lateStrongRoot, () => 80n, source);
    getControlStoreWorkerClient().setFileStorageAdmission(lateStrongRoot, lateStrong);

    resumeSample.release();
    await expect(pending).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
    expect(getControlStoreWorkerClient().getFileStorageAdmission(lateStrongRoot)).toBe(lateStrong);
  });

  it('R3 A2 (missing root): keeps a temporarily missing stronger bound root in the maximum without classifying from its parent', async () => {
    const base = tempRoot('mt06-r3-a2-enoent-');
    const weakRoot = join(base, 'weak');
    const strongRoot = join(base, 'strong');
    const movedAside = join(base, 'strong-aside');
    mkdirSync(weakRoot);
    mkdirSync(strongRoot);

    const realStat = fsPromises.stat;
    const realStatSync = fs.statSync;
    const resolvedBase = resolve(base);
    // Simulate parent directory living on a DIFFERENT device than weakRoot, so walking up from missing strongRoot would falsely exclude it!
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const result = await realStat(target, options as { bigint: true });
      if (resolve(String(target)) === resolvedBase) {
        return { ...result, dev: (result.dev as bigint) + 999n };
      }
      return result;
    });
    vi.spyOn(fs, 'statSync').mockImplementation(((
      target: fs.PathLike,
      options?: fs.StatSyncOptions
    ) => {
      const result = realStatSync(target, options as { bigint: true });
      if (resolve(String(target)) === resolvedBase) {
        return { ...result, dev: BigInt(result.dev) + 999n };
      }
      return result;
    }) as typeof fs.statSync);
    syncBuiltinESMExports();

    const source = () => 100n;
    const weak = new FileStorageAdmission(weakRoot, () => 0n, source);
    const strong = new FileStorageAdmission(strongRoot, () => 80n, source);
    getControlStoreWorkerClient().setFileStorageAdmission(weakRoot, weak);
    getControlStoreWorkerClient().setFileStorageAdmission(strongRoot, strong);

    // Temporarily move strongRoot away (ENOENT).
    renameSync(strongRoot, movedAside);
    try {
      await expect(weak.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
        code: 'storage_capacity_unavailable',
      });
      expect(() => weak.reserve(bytesOf(60n))).toThrow('Storage capacity');
    } finally {
      renameSync(movedAside, strongRoot);
    }

    // Even after restoration, strongRoot stays live on the same device and continues refusing.
    await expect(weak.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    expect(strong).toBeDefined();
  });

  it('R3 A2 (I/O error): keeps an unreadable stronger bound root on one-shot EIO for both async and sync probes', async () => {
    const base = tempRoot('mt06-r3-a2-eio-');
    const weakRoot = join(base, 'weak');
    const strongRoot = join(base, 'strong');
    mkdirSync(weakRoot);
    mkdirSync(strongRoot);

    const resolvedStrong = resolve(strongRoot);
    const realStat = fsPromises.stat;
    const realStatSync = fs.statSync;
    let failAsyncOnce = true;
    let failSyncOnce = true;

    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      if (failAsyncOnce && resolve(String(target)) === resolvedStrong) {
        failAsyncOnce = false;
        const err = new Error('simulated EIO') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return realStat(target, options as { bigint: true });
    });
    vi.spyOn(fs, 'statSync').mockImplementation(((
      target: fs.PathLike,
      options?: fs.StatSyncOptions
    ) => {
      if (failSyncOnce && resolve(String(target)) === resolvedStrong) {
        failSyncOnce = false;
        const err = new Error('simulated EIO') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return realStatSync(target, options as { bigint: true });
    }) as typeof fs.statSync);
    syncBuiltinESMExports();

    const source = () => 100n;
    const weak = new FileStorageAdmission(weakRoot, () => 0n, source);
    const strong = new FileStorageAdmission(strongRoot, () => 80n, source);
    getControlStoreWorkerClient().setFileStorageAdmission(weakRoot, weak);
    getControlStoreWorkerClient().setFileStorageAdmission(strongRoot, strong);

    // One-shot EIO must not drop the stronger binding.
    await expect(weak.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    expect(() => weak.reserve(bytesOf(60n))).toThrow('Storage capacity');
    // Subsequent healthy calls still refuse because strongRoot is on the same device.
    await expect(weak.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    expect(strong).toBeDefined();
  });

  it('refuses when the configured reserve increases during a paused async read', async () => {
    const root = tempRoot('mt06-policy-increase-');
    let reserve = 0n;
    const sampling = gate();
    const resume = gate();
    const source = async (): Promise<bigint> => {
      sampling.release();
      await resume.promise;
      return 100n;
    };

    const admission = new FileStorageAdmission(root, () => reserve, source);
    const pending = admission.reserveAsync(bytesOf(60n));
    await sampling.promise;

    reserve = 80n;
    resume.release();

    await expect(pending).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });
  });

  it('excludes a sibling root proven to be on another device, unless joined to this device by actual use', async () => {
    const base = tempRoot('mt06-diff-device-sibling-');
    const rootDev1 = join(base, 'dev1');
    const rootDev2 = join(base, 'dev2');
    const separateMountOnDev1 = join(base, 'dev2-content-on-dev1');
    mkdirSync(rootDev1);
    mkdirSync(rootDev2);
    mkdirSync(separateMountOnDev1);

    const resolvedDev1 = resolve(rootDev1);
    const resolvedDev2 = resolve(rootDev2);
    const resolvedMountOnDev1 = resolve(separateMountOnDev1);
    const realStat = fsPromises.stat;

    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (resolved === resolvedDev1 || resolved === resolvedMountOnDev1) {
        return { ...info, dev: 1001n };
      }
      if (resolved === resolvedDev2) {
        return { ...info, dev: 2002n };
      }
      return info;
    });
    syncBuiltinESMExports();

    const source = () => 100n;
    const weakOnDev1 = new FileStorageAdmission(rootDev1, () => 0n, source);
    const strongOnDev2 = new FileStorageAdmission(rootDev2, () => 80n, source);

    // Before strongOnDev2 has ever used dev1, it is proven to be on dev2 -> excluded on dev1.
    const granted = await weakOnDev1.reserveAsync(bytesOf(60n));
    granted.release();

    // Now strongOnDev2 uses a separate content mount located on dev1 via forPath.
    const used = await strongOnDev2.forPath(separateMountOnDev1).reserveAsync(bytesOf(10n));
    used.release();

    // Now strongOnDev2 is joined to dev1 by actual use -> weakOnDev1 must include its 80 margin.
    await expect(weakOnDev1.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
  });

  it('makes derived path bindings visible on setFileStorageAdmission and retires superseded bindings without clearing outstanding bytes', async () => {
    const base = tempRoot('mt06-retire-binding-');
    const weakRoot = join(base, 'weak');
    const boundRoot = join(base, 'bound');
    const derivedPath = join(boundRoot, 'candidate');
    mkdirSync(weakRoot);
    mkdirSync(boundRoot);
    mkdirSync(derivedPath);

    const source = () => 100n;
    const weak = new FileStorageAdmission(weakRoot, () => 0n, source);
    const parentStrong = new FileStorageAdmission(boundRoot, () => 80n, source);
    const client = getControlStoreWorkerClient();

    // Bind parentStrong then supersede it with a 0-reserve admission while holding 30 outstanding bytes.
    client.setFileStorageAdmission(boundRoot, parentStrong);
    const held = await parentStrong.reserveAsync(bytesOf(20n));

    const replacement = new FileStorageAdmission(boundRoot, () => 0n, source);
    client.setFileStorageAdmission(boundRoot, replacement);

    // Outstanding 20 bytes from parentStrong are NOT cleared: 81 refuses, 80 fits (proving 80 reserve was retired!).
    await expect(weak.reserveAsync(bytesOf(81n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    const fits80 = await weak.reserveAsync(bytesOf(80n));
    fits80.release();

    // Explicitly binding a derived path with 80 reserve makes it visible in the same turn.
    const anotherStrong = new FileStorageAdmission(boundRoot, () => 80n, source);
    // Supersede anotherStrong's root first so only the explicitly bound derived path carries the 80 reserve.
    client.setFileStorageAdmission(boundRoot, anotherStrong);
    client.setFileStorageAdmission(boundRoot, replacement);
    const derived = anotherStrong.forPath(derivedPath);
    client.setFileStorageAdmission(derivedPath, derived);

    await expect(weak.reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });

    held.release();
  });

  it('fails closed when a required policy reader throws or returns an invalid value', async () => {
    const root = tempRoot('mt06-bad-policy-');
    const throwing = new FileStorageAdmission(
      root,
      () => {
        throw new Error('config unreadable');
      },
      () => 100n
    );
    await expect(throwing.reserveAsync(bytesOf(10n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });

    const negative = new FileStorageAdmission(
      root,
      () => -1n,
      () => 100n
    );
    await expect(negative.reserveAsync(bytesOf(10n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
  });
});
