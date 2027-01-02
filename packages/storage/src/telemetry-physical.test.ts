// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as localStorage from './local.js';

const {
  checkTelemetryHeadroom,
  listTelemetrySegments,
  measureTelemetrySegmentsSync,
  removeTelemetrySegment,
  writeTelemetrySegment,
} = localStorage;

const readFilesystemStats = fs.statfs;
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), 'storage-telemetry-'));
  roots.push(root);
  const parent = join(root, 'parent');
  await fs.mkdir(parent, { mode: 0o700 });
  return { root, parent, directory: join(parent, 'data.telemetry') };
}

function filesystemCapacity(
  overrides: Partial<{ bsize: bigint; bavail: bigint; files: bigint; ffree: bigint }> = {}
) {
  return vi.spyOn(fs, 'statfs').mockImplementation(async (...args) => {
    const stats = await readFilesystemStats(...args);
    return Object.assign(stats, {
      bsize: 4096n,
      bavail: 10n,
      files: 100n,
      ffree: 20n,
      ...overrides,
    });
  });
}

describe('confined telemetry segment inventory and live measurement', () => {
  it('creates a private .telemetry directory, orders owned .jsonl.gz files chronologically, and ignores foreign entries', async () => {
    const { root, directory } = await fixture();
    expect(measureTelemetrySegmentsSync(directory, '2026-01-02')).toBe('unknown');
    expect(await listTelemetrySegments(directory)).toEqual([]);
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
    expect(measureTelemetrySegmentsSync(directory, '2026-01-02')).toEqual({
      usedBytes: 0,
      todayBytes: 0,
    });

    const ownedA = '2026-01-01T23-59-59.900Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
    const ownedB = '2026-01-02T00-00-01.100Z-22222222-2222-4222-8222-222222222222.jsonl.gz';
    const ownedC = '2026-01-02T00-00-01.100Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
    await fs.writeFile(join(directory, ownedB), Buffer.from([1, 2, 3, 4]));
    await fs.writeFile(join(directory, ownedA), Buffer.from([9, 8]));
    await fs.writeFile(join(directory, ownedC), Buffer.from([7]));

    // Foreign entries: plain file, invalid calendar date, nested directory with segment name, symlink with segment name, hardlinked file.
    const externalTarget = join(root, 'external-target.txt');
    await fs.writeFile(externalTarget, 'external-bytes');
    await fs.writeFile(join(directory, 'operator-note.txt'), 'keep-me');
    await fs.writeFile(
      join(directory, '2026-02-31T00-00-00.000Z-33333333-3333-4333-8333-333333333333.jsonl.gz'),
      'invalid-date'
    );
    await fs.mkdir(
      join(directory, '2026-01-02T01-00-00.000Z-44444444-4444-4444-8444-444444444444.jsonl.gz')
    );
    await fs.symlink(
      externalTarget,
      join(directory, '2026-01-02T02-00-00.000Z-55555555-5555-4555-8555-555555555555.jsonl.gz')
    );
    const hardlinkSource = join(root, 'hardlinked-source');
    await fs.writeFile(hardlinkSource, 'shared-inode');
    await fs.link(
      hardlinkSource,
      join(directory, '2026-01-02T03-00-00.000Z-66666666-6666-4666-8666-666666666666.jsonl.gz')
    );

    const inventory = await listTelemetrySegments(directory);
    expect(inventory.map((entry) => entry.name)).toEqual([ownedA, ownedC, ownedB]);
    expect(inventory.map((entry) => ({ day: entry.day, bytes: entry.bytes }))).toEqual([
      { day: '2026-01-01', bytes: 2 },
      { day: '2026-01-02', bytes: 1 },
      { day: '2026-01-02', bytes: 4 },
    ]);
    expect(measureTelemetrySegmentsSync(directory, '2026-01-02')).toEqual({
      usedBytes: 7,
      todayBytes: 5,
    });
    expect(measureTelemetrySegmentsSync(directory, '2026-01-03')).toEqual({
      usedBytes: 7,
      todayBytes: 0,
    });
    expect(await fs.readFile(join(directory, 'operator-note.txt'), 'utf8')).toBe('keep-me');
    expect(await fs.readFile(externalTarget, 'utf8')).toBe('external-bytes');
  });

  it.each(['sink', 'ancestor'] as const)(
    'refuses a replaced %s symlink and reports unknown measurement without touching external bytes',
    async (linkAt) => {
      const { root, parent, directory } = await fixture();
      await listTelemetrySegments(directory);
      const outside = join(root, 'outside');
      const target = linkAt === 'sink' ? outside : join(outside, 'data.telemetry');
      await fs.mkdir(target, { recursive: true });
      const sentinel = join(
        target,
        '2026-01-02T00-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz'
      );
      const bytes = Buffer.from('external diagnostic bytes');
      await fs.writeFile(sentinel, bytes);
      const linkedPath = linkAt === 'sink' ? directory : parent;
      await fs.rm(linkedPath, { recursive: true });
      await fs.symlink(outside, linkedPath, 'dir');
      await expect(listTelemetrySegments(directory)).rejects.toThrow();
      expect(measureTelemetrySegmentsSync(directory, '2026-01-02')).toBe('unknown');
      expect(await fs.readFile(sentinel)).toEqual(bytes);
    }
  );

  it.each(['sink', 'parent'] as const)(
    'refuses a regular file in the %s directory position without changing its bytes',
    async (position) => {
      const { parent, directory } = await fixture();
      const target = position === 'sink' ? directory : parent;
      await fs.rm(target, { recursive: true, force: true });
      const bytes = Buffer.from('retained non-directory');
      await fs.writeFile(target, bytes);
      await expect(listTelemetrySegments(directory)).rejects.toThrow();
      expect(measureTelemetrySegmentsSync(directory, '2026-01-02')).toBe('unknown');
      expect(await fs.readFile(target)).toEqual(bytes);
    }
  );
});

describe('telemetry filesystem headroom classification', () => {
  it('distinguishes ok, low, and unknown headroom without conflating EIO with exhaustion', async () => {
    const { root } = await fixture();
    const checked = filesystemCapacity();
    const options = {
      reserve: 39_960,
      readReserveBytes() {
        expect(this).toBe(options);
        return this.reserve;
      },
    };
    expect(await checkTelemetryHeadroom(options, root, 1_000)).toBe(true);
    expect(await checkTelemetryHeadroom(options, root, 1_001)).toBe(false);
    options.reserve = 39_959;
    expect(await checkTelemetryHeadroom(options, root, 1_001)).toBe(true);
    expect(checked).toHaveBeenCalledWith(root, { bigint: true });
  });

  it.each([
    ['negative', -1],
    ['fractional', 0.5],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
    ['unknown', Number.NaN],
  ] as const)(
    'rejects a %s reserve as unknown headroom although the space is enough',
    async (_label, reserve) => {
      const { root } = await fixture();
      filesystemCapacity({ bavail: 2n ** 60n });
      await expect(
        checkTelemetryHeadroom({ readReserveBytes: () => reserve }, root, 1)
      ).rejects.toThrow('Invalid telemetry reserve bytes.');
    }
  );

  it.each([
    ['exhausted finite inodes', { ffree: 0n }, false],
    ['unreported inode limit', { files: 0n, ffree: 0n }, true],
    ['unreported inodes and exhausted bytes', { files: 0n, ffree: 0n, bavail: 0n }, false],
  ] as const)('evaluates %s headroom as %s', async (_label, facts, expected) => {
    const { root } = await fixture();
    filesystemCapacity(facts);
    expect(await checkTelemetryHeadroom({ readReserveBytes: () => 1_000 }, root, 100)).toBe(
      expected
    );
  });

  it.each([
    ['no positive block size', { bsize: 0n }],
    ['negative available blocks', { bavail: -1n }],
  ] as const)('rejects %s filesystem statistics', async (_label, facts) => {
    const { root } = await fixture();
    filesystemCapacity(facts);
    await expect(
      checkTelemetryHeadroom({ readReserveBytes: () => 1_000 }, root, 100)
    ).rejects.toThrow('Invalid filesystem statistics.');
  });

  it('propagates statfs EIO and throwing reserve readers as unknown headroom errors', async () => {
    const { root } = await fixture();
    vi.spyOn(fs, 'statfs').mockRejectedValue(
      Object.assign(new Error('Selected filesystem refusal.'), { code: 'EIO' })
    );
    await expect(checkTelemetryHeadroom({ readReserveBytes: () => 0 }, root, 1)).rejects.toThrow(
      'Selected filesystem refusal.'
    );

    filesystemCapacity();
    await expect(
      checkTelemetryHeadroom(
        {
          readReserveBytes() {
            throw new Error('Current reserve unavailable.');
          },
        },
        root,
        1
      )
    ).rejects.toThrow('Current reserve unavailable.');
  });
});

describe('open-write-close telemetry segment ownership and replacement protection', () => {
  it('exclusively creates 0o600 files, appends when type, link count, and size match, and closes descriptors after each write', async () => {
    const { directory } = await fixture();
    await listTelemetrySegments(directory);
    const firstName = '2026-01-02T10-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
    const firstBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
    const secondBytes = Buffer.from('second-member');

    const created = await writeTelemetrySegment(
      directory,
      undefined,
      () => ({ name: firstName, day: '2026-01-02' }),
      firstBytes
    );
    expect(created.name).toBe(firstName);
    expect(created.bytes).toBe(firstBytes.length);
    expect((await fs.stat(join(directory, firstName))).mode & 0o777).toBe(0o600);

    const appended = await writeTelemetrySegment(
      directory,
      created,
      () => {
        throw new Error('must reuse matching active segment without creating a new name');
      },
      secondBytes
    );
    expect(appended).toEqual({
      ...created,
      bytes: firstBytes.length + secondBytes.length,
    });
    expect(await fs.readFile(join(directory, firstName))).toEqual(
      Buffer.concat([firstBytes, secondBytes])
    );

    await removeTelemetrySegment(directory, { ...appended, path: join(directory, firstName) });
    await expect(fs.lstat(join(directory, firstName))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['existing file', 'existing symlink'] as const)(
    'refuses an %s on exclusive creation instead of overwriting or following its bytes',
    async (kind) => {
      const { root, directory } = await fixture();
      await listTelemetrySegments(directory);
      const collidingName =
        '2026-01-02T10-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
      const original =
        kind === 'existing file' ? join(directory, collidingName) : join(root, 'orig');
      const retained = Buffer.from('retained-foreign-bytes');
      await fs.writeFile(original, retained);
      if (kind === 'existing symlink') {
        await fs.symlink(original, join(directory, collidingName));
      }

      await expect(
        writeTelemetrySegment(
          directory,
          undefined,
          () => ({ name: collidingName, day: '2026-01-02' }),
          Buffer.from('new-telemetry')
        )
      ).rejects.toThrow();
      expect(await fs.readFile(original)).toEqual(retained);
    }
  );

  it.each([
    'different-size regular replacement',
    'symlink replacement',
    'directory replacement',
    'hardlinked active file',
    'missing active file',
  ] as const)(
    'never mutates foreign bytes and starts a new segment on %s',
    async (replacementKind) => {
      const { root, directory } = await fixture();
      await listTelemetrySegments(directory);
      const firstName = '2026-01-02T10-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
      const secondName = '2026-01-02T10-00-01.000Z-22222222-2222-4222-8222-222222222222.jsonl.gz';
      const firstPayload = Buffer.from('initial-owned-bytes');
      const secondPayload = Buffer.from('next-owned-bytes');

      const active = await writeTelemetrySegment(
        directory,
        undefined,
        () => ({ name: firstName, day: '2026-01-02' }),
        firstPayload
      );
      const firstPath = join(directory, firstName);
      const foreignEqualBytes = Buffer.alloc(firstPayload.length, 0x5a);
      const foreignOtherBytes = Buffer.from('foreign-different-length-bytes');
      const externalTarget = join(root, 'external-sentinel');
      await fs.writeFile(externalTarget, foreignEqualBytes);
      const hardlinkAlias = join(root, 'hardlink-alias');

      if (replacementKind === 'hardlinked active file') {
        await fs.link(firstPath, hardlinkAlias);
      } else {
        await fs.unlink(firstPath);
        if (replacementKind === 'different-size regular replacement') {
          await fs.writeFile(firstPath, foreignOtherBytes);
        } else if (replacementKind === 'symlink replacement') {
          await fs.symlink(externalTarget, firstPath);
        } else if (replacementKind === 'directory replacement') {
          await fs.mkdir(firstPath);
        }
      }

      const rotated = await writeTelemetrySegment(
        directory,
        active,
        () => ({ name: secondName, day: '2026-01-02' }),
        secondPayload
      );
      expect(rotated.name).toBe(secondName);
      expect(rotated.bytes).toBe(secondPayload.length);
      expect(await fs.readFile(join(directory, secondName))).toEqual(secondPayload);

      if (replacementKind === 'different-size regular replacement') {
        expect(await fs.readFile(firstPath)).toEqual(foreignOtherBytes);
      } else if (replacementKind === 'symlink replacement') {
        expect(await fs.readFile(externalTarget)).toEqual(foreignEqualBytes);
      } else if (replacementKind === 'directory replacement') {
        expect((await fs.lstat(firstPath)).isDirectory()).toBe(true);
      } else if (replacementKind === 'hardlinked active file') {
        expect(await fs.readFile(hardlinkAlias)).toEqual(firstPayload);
      } else {
        await expect(fs.lstat(firstPath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    }
  );

  it('does not block on a FIFO without a reader and starts a new segment instead', async () => {
    const { directory } = await fixture();
    await listTelemetrySegments(directory);
    const firstName = '2026-01-02T10-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
    const secondName = '2026-01-02T10-00-01.000Z-22222222-2222-4222-8222-222222222222.jsonl.gz';
    const firstPath = join(directory, firstName);
    const secondPayload = Buffer.from('after-fifo-replacement');

    const active = await writeTelemetrySegment(
      directory,
      undefined,
      () => ({ name: firstName, day: '2026-01-02' }),
      Buffer.from('initial-owned-bytes')
    );
    await fs.unlink(firstPath);
    execFileSync('mkfifo', [firstPath]);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const writePromise = writeTelemetrySegment(
      directory,
      active,
      () => ({ name: secondName, day: '2026-01-02' }),
      secondPayload
    );
    const outcome = await Promise.race([
      writePromise.then((rotated) => ({ kind: 'done' as const, rotated })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), 300);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.kind === 'timeout') {
      const reader = await fs.open(firstPath, constants.O_RDONLY | constants.O_NONBLOCK);
      await reader.close();
      await writePromise.catch(() => {});
      throw new Error('writeTelemetrySegment blocked on a FIFO without a reader.');
    }

    expect(outcome.rotated.name).toBe(secondName);
    expect(outcome.rotated.bytes).toBe(secondPayload.length);
    expect((await fs.lstat(firstPath)).isFIFO()).toBe(true);
    expect(await fs.readFile(join(directory, secondName))).toEqual(secondPayload);
  });

  it('refuses a short write without retrying and propagates close failures', async () => {
    const { directory } = await fixture();
    await listTelemetrySegments(directory);
    const shortName = '2026-01-02T10-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
    const closeFailName = '2026-01-02T10-00-01.000Z-22222222-2222-4222-8222-222222222222.jsonl.gz';
    const payload = Buffer.from('complete-compressed-member');

    const realOpen = fs.open.bind(fs);
    let closedHandles = 0;
    const openShortSpy = vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
      const handle = await realOpen(...args);
      const realWrite = handle.write.bind(handle);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, 'write').mockImplementation(((buffer: Uint8Array) =>
        realWrite(buffer, 0, 3)) as FileHandle['write']);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        closedHandles += 1;
        await realClose();
      });
      return handle;
    }) as typeof fs.open);

    await expect(
      writeTelemetrySegment(
        directory,
        undefined,
        () => ({ name: shortName, day: '2026-01-02' }),
        payload
      )
    ).rejects.toThrow('Incomplete telemetry append.');
    expect(closedHandles).toBe(1);
    expect(await fs.readFile(join(directory, shortName))).toEqual(payload.subarray(0, 3));
    openShortSpy.mockRestore();

    const openCloseFailSpy = vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
      const handle = await realOpen(...args);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await realClose();
        throw new Error('Selected close failure.');
      });
      return handle;
    }) as typeof fs.open);

    await expect(
      writeTelemetrySegment(
        directory,
        undefined,
        () => ({ name: closeFailName, day: '2026-01-02' }),
        payload
      )
    ).rejects.toThrow('Selected close failure.');
    openCloseFailSpy.mockRestore();
  });

  it('re-verifies segment type, link count, and size before removal and refuses symlinks, different-size files, or hardlinks without unlinking', async () => {
    const { root, directory } = await fixture();
    await listTelemetrySegments(directory);
    const name = '2026-01-01T10-00-00.000Z-11111111-1111-4111-8111-111111111111.jsonl.gz';
    const filePath = join(directory, name);
    await fs.writeFile(filePath, Buffer.from('original-segment'));
    const [listed] = await listTelemetrySegments(directory);
    expect(listed).toBeDefined();

    // 1. Swapping the segment for a symlink between listing and removal refuses to unlink either link or target.
    const externalTarget = join(root, 'external-keep.txt');
    await fs.writeFile(externalTarget, 'keep-external');
    await fs.unlink(filePath);
    await fs.symlink(externalTarget, filePath);
    await expect(removeTelemetrySegment(directory, listed!)).rejects.toThrow(
      'Telemetry segment changed before removal.'
    );
    expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(externalTarget, 'utf8')).toBe('keep-external');

    // 2. Swapping for a regular file of another size refuses to unlink the replacement.
    await fs.unlink(filePath);
    const replacement = Buffer.alloc(listed!.bytes + 7, 0x58);
    await fs.writeFile(filePath, replacement);
    await expect(removeTelemetrySegment(directory, listed!)).rejects.toThrow(
      'Telemetry segment changed before removal.'
    );
    expect(await fs.readFile(filePath)).toEqual(replacement);

    // 3. Re-listing adopts the single-link regular file and removes it when unchanged, while a hardlink of the same size is refused.
    const [relisted] = await listTelemetrySegments(directory);
    const alias = join(root, 'hardlink-alias.txt');
    await fs.link(filePath, alias);
    await expect(removeTelemetrySegment(directory, relisted!)).rejects.toThrow(
      'Telemetry segment changed before removal.'
    );
    await fs.unlink(alias);
    await removeTelemetrySegment(directory, relisted!);
    await expect(fs.lstat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
