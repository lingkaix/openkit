// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import fsPromises, {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pack } from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileStorageAdmission } from '../artifacts/file-admission.js';
import { createKnowledgePackageStaging, stageKnowledgePackage } from './archive.js';

const payload = Buffer.from([0, 255, 13, 10, 65, 128]);
let parent: string;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), 'openkit-knowledge-package-archive-'));
  await writeFile(join(parent, 'original.bin'), payload);
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(parent, { recursive: true, force: true });
});

/** Encodes actual tar members; Request supplies the real extraction byte stream. */
async function archiveRequest(
  entries: { name: string; bytes?: Buffer; type?: 'directory' | 'symlink'; linkname?: string }[]
): Promise<Request> {
  const archive = pack();
  for (const { bytes, ...header } of entries) archive.entry(header, bytes ?? Buffer.alloc(0));
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive) {
    if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
  }
  return new Request('http://localhost/package', {
    method: 'POST',
    headers: { 'content-type': 'application/x-tar' },
    body: new Uint8Array(Buffer.concat(chunks)),
  });
}

describe('Knowledge package request-private trees', () => {
  it('stages exact tar bytes privately and removes the caller-owned tree', async () => {
    const dataRoot = join(parent, 'data');
    const staging = await createKnowledgePackageStaging(dataRoot);
    const member = join(staging.root, 'raw/nested/original.bin');
    try {
      expect(dirname(staging.root)).toBe(join(dataRoot, 'server/files/workspace-archive-requests'));
      await stageKnowledgePackage(
        await archiveRequest([
          { name: 'raw/empty/', type: 'directory' },
          { name: 'raw/nested/original.bin', bytes: await readFile(join(parent, 'original.bin')) },
        ]),
        staging.root,
        new FileStorageAdmission(staging.root, () => 0n)
      );
      expect(await readFile(member)).toEqual(payload);
      for (const path of [
        dirname(staging.root),
        staging.root,
        join(staging.root, 'raw/empty'),
        dirname(member),
      ])
        expect((await stat(path)).mode & 0o777).toBe(0o700);
    } finally {
      await staging.remove();
    }
    for (const path of [dirname(member), staging.root])
      await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(parent, 'original.bin'))).toEqual(payload);
    await staging.remove();
    expect(await readdir(dirname(staging.root))).toEqual([]);
    expect(await readdir(dataRoot)).toEqual(['server']);
  });

  it('refuses tar links and preserves the source after caller cleanup', async () => {
    const dataRoot = join(parent, 'data');
    const staging = await createKnowledgePackageStaging(dataRoot);
    const member = join(staging.root, 'raw/nested/original.bin');
    try {
      await expect(
        stageKnowledgePackage(
          await archiveRequest([
            { name: 'raw/nested/original.bin', bytes: payload },
            {
              name: 'raw/nested/link.bin',
              type: 'symlink',
              linkname: join(parent, 'original.bin'),
            },
          ]),
          staging.root,
          new FileStorageAdmission(staging.root, () => 0n)
        )
      ).rejects.toThrow();
      expect(await readFile(member)).toEqual(payload);
      await expect(lstat(join(staging.root, 'raw/nested/link.bin'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await staging.remove();
    }
    for (const path of [dirname(member), staging.root])
      await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(parent, 'original.bin'))).toEqual(payload);
    expect(await readdir(dataRoot)).toEqual(['server']);
  });

  it('A7: removes failed owned member before releasing reservation on close failure and retains charge if unlink fails', async () => {
    const dataRoot = join(parent, 'data-a7');
    const staging = await createKnowledgePackageStaging(dataRoot);
    const member = join(staging.root, 'raw/nested/original.bin');
    const admission = new FileStorageAdmission(staging.root, () => 0n);

    const realOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen(path, ...rest);
      if (String(path) === member) {
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await realClose();
          throw new Error('EIO: archive member close failed');
        });
      }
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();

    let memberExistedAtRelease: boolean | undefined;
    let releases = 0;
    const realReserveAsync = admission.reserveAsync.bind(admission);
    vi.spyOn(admission, 'reserveAsync').mockImplementation(async (...args) => {
      const reservation = await realReserveAsync(...args);
      const realRelease = reservation.release.bind(reservation);
      return {
        ...reservation,
        release: () => {
          releases += 1;
          memberExistedAtRelease = existsSync(member);
          realRelease();
        },
      };
    });

    try {
      await expect(
        stageKnowledgePackage(
          await archiveRequest([{ name: 'raw/nested/original.bin', bytes: payload }]),
          staging.root,
          admission
        )
      ).rejects.toThrow('EIO: archive member close failed');

      expect(releases).toBe(1);
      expect(memberExistedAtRelease).toBe(false);
      expect(existsSync(member)).toBe(false);
    } finally {
      await staging.remove();
    }

    // Part 2: when member unlink fails, ArtifactPayloadCleanupError keeps both causes and does not release capacity.
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const staging2 = await createKnowledgePackageStaging(dataRoot);
    const member2 = join(staging2.root, 'raw/nested/original.bin');
    const admission2 = new FileStorageAdmission(staging2.root, () => 0n);
    const realOpen2 = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen2(path, ...rest);
      if (String(path) === member2) {
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await realClose();
          throw new Error('EIO: member close failed 2');
        });
      }
      return handle;
    }) as typeof fsPromises.open);
    const realUnlink = fsPromises.unlink.bind(fsPromises);
    vi.spyOn(fsPromises, 'unlink').mockImplementation((async (path) => {
      if (String(path) === member2) throw new Error('EACCES: unlink denied');
      return realUnlink(path);
    }) as typeof fsPromises.unlink);
    syncBuiltinESMExports();

    let releases2 = 0;
    const realReserveAsync2 = admission2.reserveAsync.bind(admission2);
    vi.spyOn(admission2, 'reserveAsync').mockImplementation(async (...args) => {
      const reservation = await realReserveAsync2(...args);
      const realRelease = reservation.release.bind(reservation);
      return {
        ...reservation,
        release: () => {
          releases2 += 1;
          realRelease();
        },
      };
    });

    try {
      const caught = await stageKnowledgePackage(
        await archiveRequest([{ name: 'raw/nested/original.bin', bytes: payload }]),
        staging2.root,
        admission2
      ).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(AggregateError);
      expect(
        (caught as AggregateError).errors.map((cause) =>
          cause instanceof Error ? cause.message : ''
        )
      ).toEqual(expect.arrayContaining(['EIO: member close failed 2', 'EACCES: unlink denied']));
      expect(releases2).toBe(0);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await staging2.remove();
    }

    // Part 3: never removes a foreign existing member when O_EXCL fails with EEXIST.
    const staging3 = await createKnowledgePackageStaging(dataRoot);
    const foreignMember = join(staging3.root, 'raw/nested/original.bin');
    await mkdir(dirname(foreignMember), { recursive: true });
    await writeFile(foreignMember, Buffer.from('foreign-bytes'));
    try {
      await expect(
        stageKnowledgePackage(
          await archiveRequest([{ name: 'raw/nested/original.bin', bytes: payload }]),
          staging3.root,
          new FileStorageAdmission(staging3.root, () => 0n)
        )
      ).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(foreignMember, 'utf8')).toBe('foreign-bytes');
    } finally {
      await staging3.remove();
    }

    // Part 4: preserves primary write error and secondary close error when removal succeeds and releases capacity.
    const staging4 = await createKnowledgePackageStaging(dataRoot);
    const member4 = join(staging4.root, 'raw/nested/original.bin');
    const admission4 = new FileStorageAdmission(staging4.root, () => 0n);
    const realOpen4 = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation((async (path, ...rest) => {
      const handle = await realOpen4(path, ...rest);
      if (String(path) === member4) {
        vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(new Error('member write failed'));
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await realClose();
          throw new Error('member close failed');
        });
      }
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();

    let releases4 = 0;
    const realReserveAsync4 = admission4.reserveAsync.bind(admission4);
    vi.spyOn(admission4, 'reserveAsync').mockImplementation(async (...args) => {
      const reservation = await realReserveAsync4(...args);
      const realRelease = reservation.release.bind(reservation);
      return {
        ...reservation,
        release: () => {
          releases4 += 1;
          realRelease();
        },
      };
    });

    try {
      const caught4 = await stageKnowledgePackage(
        await archiveRequest([{ name: 'raw/nested/original.bin', bytes: payload }]),
        staging4.root,
        admission4
      ).catch((error: unknown) => error);
      expect(caught4).toBeInstanceOf(AggregateError);
      expect((caught4 as Error).message).not.toContain('requires cleanup');
      expect(
        (caught4 as AggregateError).errors.map((cause) =>
          cause instanceof Error ? cause.message : ''
        )
      ).toEqual(['member write failed', 'member close failed']);
      expect(releases4).toBe(1);
      expect(existsSync(member4)).toBe(false);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await staging4.remove();
    }
  });
});
