import { mkdtempSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FileAdmissionError,
  FileStorageAdmission,
  type FileWriteCapacity,
} from './file-admission.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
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
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe('A-STO-16 atomic async capacity grants and falsifying probe', () => {
  it('falsifying probe: refuses B after A completes, writes 60, records write, and releases, then admits fresh 40 at equality', async () => {
    const root = tempRoot('mt06-falsifying-probe-');
    let physicalFree = 100n;
    const observedA = gate();
    const releaseA = gate();
    const observedB = gate();
    const releaseB = gate();
    let sampleCall = 0;

    const source = async (): Promise<bigint> => {
      const snapshot = physicalFree;
      sampleCall += 1;
      if (sampleCall === 1) {
        observedA.release();
        await releaseA.promise;
        return snapshot;
      }
      if (sampleCall === 2) {
        observedB.release();
        await releaseB.promise;
        return snapshot;
      }
      return snapshot;
    };

    const admission = new FileStorageAdmission(root, () => 0n, source);
    let bEffectCalled = false;

    const requestA = admission.reserveAsync(bytesOf(60n));
    await observedA.promise;

    const requestB = admission.reserveAsync(bytesOf(60n)).then((reservation) => {
      bEffectCalled = true;
      return reservation;
    });
    await observedB.promise;

    // Complete A: grant 60, write 60 (physical free drops to 40), record write, release A.
    releaseA.release();
    const reservationA = await requestA;
    physicalFree = 40n;
    reservationA.recordWritten(60);
    reservationA.release();

    // Deliver B's stale reply (100) while outstanding is now zero.
    releaseB.release();
    await expect(requestB).rejects.toMatchObject({
      name: 'FileAdmissionError',
      code: 'storage_capacity_unavailable',
    });
    expect(bEffectCalled).toBe(false);

    // A fresh 40-byte request must succeed at equality (proving no leaked claim).
    const fresh40 = await admission.reserveAsync(bytesOf(40n));
    fresh40.release();
  });

  it('admits only one of two simultaneous 60-byte grants from 100 available with zero margin', async () => {
    const root = tempRoot('mt06-simultaneous-');
    const observedA = gate();
    const observedB = gate();
    const releaseBoth = gate();
    let sampleCall = 0;

    const source = async (): Promise<bigint> => {
      sampleCall += 1;
      if (sampleCall === 1) {
        observedA.release();
        await releaseBoth.promise;
        return 100n;
      }
      if (sampleCall === 2) {
        observedB.release();
        await releaseBoth.promise;
        return 100n;
      }
      return 100n;
    };

    const admission = new FileStorageAdmission(root, () => 0n, source);
    const reqA = admission.reserveAsync(bytesOf(60n));
    await observedA.promise;
    const reqB = admission.reserveAsync(bytesOf(60n));
    await observedB.promise;

    releaseBoth.release();
    const results = await Promise.allSettled([reqA, reqB]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(FileAdmissionError);
    (fulfilled[0] as PromiseFulfilledResult<Awaited<typeof reqA>>).value.release();
  });

  it('performs one bounded fresh resample when a competing grant releases without writing', async () => {
    const root = tempRoot('mt06-release-without-write-');
    const physicalFree = 100n;
    const observedA = gate();
    const releaseA = gate();
    const observedB = gate();
    const releaseB = gate();
    let sampleCall = 0;

    const source = async (): Promise<bigint> => {
      sampleCall += 1;
      if (sampleCall === 1) {
        observedA.release();
        await releaseA.promise;
        return physicalFree;
      }
      if (sampleCall === 2) {
        observedB.release();
        await releaseB.promise;
        return physicalFree;
      }
      return physicalFree;
    };

    const admission = new FileStorageAdmission(root, () => 0n, source);
    const reqA = admission.reserveAsync(bytesOf(60n));
    await observedA.promise;
    const reqB = admission.reserveAsync(bytesOf(60n));
    await observedB.promise;

    // A completes and releases WITHOUT writing (physical free remains 100).
    releaseA.release();
    const reservationA = await reqA;
    reservationA.release();

    // B's stale reply sees conservative shortfall with observed decrease -> one fresh resample -> succeeds.
    releaseB.release();
    const reservationB = await reqB;
    expect(sampleCall).toBe(3);
    reservationB.release();
  });

  it('enforces ordinary reserve vs control margin exact equality boundary (100 free, 80 margin)', async () => {
    const root = tempRoot('mt06-ordinary-control-');
    const admission = new FileStorageAdmission(
      root,
      () => 80n,
      () => 100n
    );

    await expect(admission.reserveAsync(bytesOf(21n), 'ordinary')).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    const ordinary20 = await admission.reserveAsync(bytesOf(20n), 'ordinary');
    const control80 = await admission.reserveAsync(bytesOf(80n), 'control');
    await expect(admission.reserveAsync(bytesOf(1n), 'control')).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    await expect(admission.reserveAsync(bytesOf(1n), 'ordinary')).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });

    ordinary20.release();
    control80.release();
  });

  it('keeps independent injected sources completely isolated on the same directory', async () => {
    const root = tempRoot('mt06-independent-sources-');
    const sourceA = () => 100n;
    const sourceB = () => 100n;
    const strongA = new FileStorageAdmission(root, () => 80n, sourceA);
    const weakB = new FileStorageAdmission(root, () => 0n, sourceB);

    const holdA = await strongA.reserveAsync(bytesOf(20n));
    // Independent source B sees neither strongA's 80 margin nor its 20 outstanding bytes.
    const holdB = await weakB.reserveAsync(bytesOf(100n));
    holdB.release();
    holdA.release();
  });

  it('enforces one device per adjustable reservation and isolates credit across atomic batch entries (A3)', async () => {
    const rootA = tempRoot('mt06-dev-credit-a-');
    const rootB = tempRoot('mt06-dev-credit-b-');
    const resolvedA = resolve(rootA);
    const resolvedB = resolve(rootB);
    const realStat = fsPromises.stat;
    vi.spyOn(fsPromises, 'stat').mockImplementation(async (target, options) => {
      const info = await realStat(target, options as { bigint: true });
      const resolved = resolve(String(target));
      if (resolved === resolvedA || resolved.startsWith(`${resolvedA}/`)) {
        return { ...info, dev: (info.dev as bigint) + 101n };
      }
      if (resolved === resolvedB || resolved.startsWith(`${resolvedB}/`)) {
        return { ...info, dev: (info.dev as bigint) + 202n };
      }
      return info;
    });
    syncBuiltinESMExports();

    const source = () => 100n;
    const owner = new FileStorageAdmission(rootA, () => 0n, source);

    // 1. A single adjustable reservation across distinct devices A and B must refuse without charging either device.
    await expect(
      owner.reserveTargetsAsync([
        { path: rootA, writes: bytesOf(60n) },
        { path: rootB, writes: bytesOf(60n) },
      ])
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });

    const verifyUnchargedA = await owner.forPath(rootA).reserveAsync(bytesOf(100n));
    const verifyUnchargedB = await owner.forPath(rootB).reserveAsync(bytesOf(100n));
    verifyUnchargedA.release();
    verifyUnchargedB.release();

    // 2. Atomic multi-device failure leaves neither device charged.
    await expect(
      owner.reserveBatchAsync([
        { targets: [{ path: rootA, writes: bytesOf(60n) }] },
        { targets: [{ path: rootB, writes: bytesOf(101n) }] },
      ])
    ).rejects.toMatchObject({ code: 'storage_capacity_unavailable' });

    // 3. Atomic multi-device admission via separate batch entries isolates recordWritten, reduceTo, and consumePrepared per device.
    const [resA, resB] = await owner.reserveBatchAsync([
      { targets: [{ path: rootA, writes: bytesOf(60n) }] },
      { targets: [{ path: rootB, writes: bytesOf(60n) }] },
    ]);
    expect(resA).toBeDefined();
    expect(resB).toBeDefined();

    await resB!.assertReceivingDevice!(join(rootB, 'b'));
    await expect(resB!.assertReceivingDevice!(join(rootA, 'a'))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });

    // Adjusting device B via recordWritten, consumePrepared, and reduceTo never frees device A's 60 bytes.
    const preparedB = resB!.consumePrepared!(20);
    preparedB.recordWritten(20);
    preparedB.release();
    resB!.recordWritten(20);
    resB!.reduceTo(0n);

    // Device A still owes 60 of 100, so a second 60-byte request on device A must refuse.
    await expect(owner.forPath(rootA).reserveAsync(bytesOf(60n))).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    // Device B is fully settled, so 100 on B succeeds.
    const freshB = await owner.forPath(rootB).reserveAsync(bytesOf(100n));
    freshB.release();

    resB!.release();
    resA!.release();

    // Once A is released, 60 on A succeeds.
    const freshA = await owner.forPath(rootA).reserveAsync(bytesOf(60n));
    freshA.release();
  });
});
