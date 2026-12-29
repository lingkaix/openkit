// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertCanonicalDirectoryAsync,
  assertCanonicalRegularFileAsync,
  CanonicalPublicationError,
  measureCanonicalFileAsync,
  readCanonicalFileAsync,
  readCanonicalTextFileAsync,
  verifyCanonicalFileAsync,
  writeCanonicalFileAtomicAsync,
} from './local.js';

const hooks = vi.hoisted(() => ({
  onOpen: null as ((path: string, handle: import('node:fs/promises').FileHandle) => void) | null,
  onLink: null as ((source: string, target: string) => Promise<void> | void) | null,
  onRm: null as ((path: string) => Promise<void> | void) | null,
  onRandomUUID: null as (() => void) | null,
}));

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: ((...args: Parameters<typeof actual.randomUUID>) => {
      hooks.onRandomUUID?.();
      return actual.randomUUID(...args);
    }) as typeof actual.randomUUID,
  };
});

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      hooks.onOpen?.(String(args[0]), handle);
      return handle;
    }) as typeof actual.open,
    link: (async (
      source: Parameters<typeof actual.link>[0],
      target: Parameters<typeof actual.link>[1]
    ) => {
      if (hooks.onLink) await hooks.onLink(String(source), String(target));
      return actual.link(source, target);
    }) as typeof actual.link,
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      if (hooks.onRm) await hooks.onRm(String(args[0]));
      return actual.rm(...args);
    }) as typeof actual.rm,
  };
});

const roots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  hooks.onOpen = null;
  hooks.onLink = null;
  hooks.onRm = null;
  hooks.onRandomUUID = null;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('exact async reads and create-only immutable publication', () => {
  it('Probe (a): rejects an omitted-length read when an in-place writer overwrites the file mid-read', async () => {
    const dir = createTempDir('probe-a-omitted-len-');
    const target = join(dir, 'record.bin');
    const size = 131_072; // 2 x 64 KiB chunks
    writeFileSync(target, Buffer.alloc(size, 0x41)); // all 'A'

    let readCalls = 0;
    let overwrote = false;
    hooks.onOpen = (openedPath, handle) => {
      if (openedPath !== target) return;
      const realRead = handle.read.bind(handle);
      handle.read = (async (...args: Parameters<typeof realRead>) => {
        readCalls += 1;
        if (readCalls === 2 && !overwrote) {
          overwrote = true;
          // Real clock tick guarantees OS mtime/ctime advance on an in-place overwrite.
          await new Promise((resolve) => setTimeout(resolve, 15));
          const fd = openSync(target, 'r+');
          try {
            writeSync(fd, Buffer.alloc(size, 0x42), 0, size, 0); // all 'B'
          } finally {
            closeSync(fd);
          }
        }
        return realRead(...args);
      }) as typeof handle.read;
    };

    await expect(readCanonicalFileAsync(target)).rejects.toThrow(/changed|size/i);
    expect(overwrote).toBe(true);
  });

  it('Probe (a-text): rejects readCanonicalTextFileAsync on an in-place overwrite mid-read', async () => {
    const dir = createTempDir('probe-a-text-');
    const target = join(dir, 'record.txt');
    const size = 131_072;
    writeFileSync(target, 'A'.repeat(size), 'utf8');

    let readCalls = 0;
    let overwrote = false;
    hooks.onOpen = (openedPath, handle) => {
      if (openedPath !== target) return;
      const realRead = handle.read.bind(handle);
      handle.read = (async (...args: Parameters<typeof realRead>) => {
        readCalls += 1;
        if (readCalls === 2 && !overwrote) {
          overwrote = true;
          await new Promise((resolve) => setTimeout(resolve, 15));
          const fd = openSync(target, 'r+');
          try {
            writeSync(fd, Buffer.alloc(size, 0x42), 0, size, 0);
          } finally {
            closeSync(fd);
          }
        }
        return realRead(...args);
      }) as typeof handle.read;
    };

    await expect(readCanonicalTextFileAsync(target)).rejects.toThrow(/changed|size/i);
    expect(overwrote).toBe(true);
  });

  it('Probe (a-append): rejects an omitted-length read when bytes are appended after stat', async () => {
    const dir = createTempDir('probe-a-append-');
    const target = join(dir, 'append.bin');
    writeFileSync(target, Buffer.alloc(16, 0x41));

    let readCalls = 0;
    let appended = false;
    hooks.onOpen = (openedPath, handle) => {
      if (openedPath !== target) return;
      const realRead = handle.read.bind(handle);
      handle.read = (async (...args: Parameters<typeof realRead>) => {
        readCalls += 1;
        if (readCalls === 1 && !appended) {
          appended = true;
          const fd = openSync(target, 'a');
          try {
            writeSync(fd, Buffer.from('Z'));
          } finally {
            closeSync(fd);
          }
        }
        return realRead(...args);
      }) as typeof handle.read;
    };

    await expect(readCanonicalFileAsync(target)).rejects.toThrow(
      /changed|size|ended|extra|trailing/i
    );
    expect(appended).toBe(true);
  });

  it('Probe (a-rename): rejects an omitted-length read when target is atomically replaced by rename mid-read', async () => {
    const dir = createTempDir('probe-a-rename-');
    const target = join(dir, 'replaced.bin');
    const replacement = join(dir, 'replacement.bin');
    const size = 131_072;
    writeFileSync(target, Buffer.alloc(size, 0x41));
    writeFileSync(replacement, Buffer.alloc(size, 0x42));

    let readCalls = 0;
    let replaced = false;
    hooks.onOpen = (openedPath, handle) => {
      if (openedPath !== target) return;
      const realRead = handle.read.bind(handle);
      handle.read = (async (...args: Parameters<typeof realRead>) => {
        readCalls += 1;
        if (readCalls === 2 && !replaced) {
          replaced = true;
          const { renameSync } = await import('node:fs');
          renameSync(replacement, target);
        }
        return realRead(...args);
      }) as typeof handle.read;
    };

    await expect(readCanonicalFileAsync(target)).rejects.toThrow(/changed/i);
    expect(replaced).toBe(true);
  });

  it('Probe (b): create-only publish racing a second publisher of different bytes keeps winner and refuses loser', async () => {
    const dir = createTempDir('probe-b-create-only-');
    const target = join(dir, 'immutable.json');

    let firstAtSync!: () => void;
    const firstReachedSync = new Promise<void>((resolve) => {
      firstAtSync = resolve;
    });
    let releaseFirstSync!: () => void;
    const holdFirstSync = new Promise<void>((resolve) => {
      releaseFirstSync = resolve;
    });

    let heldFirstTemp = false;
    hooks.onOpen = (openedPath, handle) => {
      if (!openedPath.endsWith('.tmp') || heldFirstTemp) return;
      heldFirstTemp = true;
      const realSync = handle.sync.bind(handle);
      handle.sync = async () => {
        await realSync();
        firstAtSync();
        await holdFirstSync;
      };
    };

    let res1Released = 0;
    let res2Released = 0;
    const res1 = {
      recordWritten: () => {},
      assertAvailableAsync: async () => {},
      release: () => {
        res1Released += 1;
      },
    };
    const res2 = {
      recordWritten: () => {},
      assertAvailableAsync: async () => {},
      release: () => {
        res2Released += 1;
      },
    };

    const loserBytes = '{"owner":"loser"}';
    const winnerBytes = '{"owner":"winner"}';

    const publisher1 = writeCanonicalFileAtomicAsync(
      target,
      loserBytes,
      Buffer.byteLength(loserBytes),
      res1,
      undefined,
      'create'
    );
    void publisher1.catch(() => {});

    // Wait until Publisher 1 has staged and synced its temp file, immediately before publication.
    await firstReachedSync;

    // Run Publisher 2 concurrently to completion while Publisher 1 is held before publish.
    await expect(
      writeCanonicalFileAtomicAsync(
        target,
        winnerBytes,
        Buffer.byteLength(winnerBytes),
        res2,
        undefined,
        'create'
      )
    ).resolves.toBeUndefined();
    expect(readFileSync(target, 'utf8')).toBe(winnerBytes);

    // Release Publisher 1: must fail with EEXIST without replacing winner.
    releaseFirstSync();
    await expect(publisher1).rejects.toMatchObject({ code: 'EEXIST' });

    expect(readFileSync(target, 'utf8')).toBe(winnerBytes);
    expect(readdirSync(dir)).toEqual(['immutable.json']);
    expect(res1Released).toBe(1);
    expect(res2Released).toBe(1);
  });

  it('verifies measureCanonicalFileAsync, verifyCanonicalFileAsync, directory helpers, and symlink refusals', async () => {
    const dir = createTempDir('storage-async-helpers-');
    const sub = join(dir, 'nested');
    mkdirSync(sub, { mode: 0o700 });
    await assertCanonicalDirectoryAsync(sub);

    const file = join(sub, 'item.bin');
    const body = Buffer.from('exact-verified-content');
    writeFileSync(file, body);
    await assertCanonicalRegularFileAsync(file);

    const measured = await measureCanonicalFileAsync(file);
    const expectedDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    expect(measured).toEqual({ byteLength: body.byteLength, contentDigest: expectedDigest });
    await verifyCanonicalFileAsync(file, measured, 1);

    const linkPath = join(sub, 'sym');
    symlinkSync(file, linkPath);
    await expect(assertCanonicalRegularFileAsync(linkPath)).rejects.toThrow(/symbolic link/);
    await expect(assertCanonicalDirectoryAsync(linkPath)).rejects.toThrow(/symbolic link/);
    await expect(readCanonicalFileAsync(linkPath)).rejects.toThrow(/symbolic link/);
  });

  it('handles atomic write short writes, file-sync failure, directory-sync failure, and denied cleanup retention', async () => {
    const dir = createTempDir('storage-atomic-faults-');
    const target = join(dir, 'doc.txt');
    writeFileSync(target, 'original');

    // Short write + file sync failure retains original target and cleans up temp file.
    let writtenCount = 0;
    let released = 0;
    hooks.onOpen = (openedPath, handle) => {
      if (!openedPath.endsWith('.tmp')) return;
      const realWrite = handle.write.bind(handle);
      handle.write = (async (buf: Uint8Array, off?: number, len?: number) => {
        return realWrite(buf, off ?? 0, Math.min(2, len ?? buf.byteLength));
      }) as typeof handle.write;
      handle.sync = async () => {
        throw new Error('synthetic-file-sync');
      };
    };
    await expect(
      writeCanonicalFileAtomicAsync(
        target,
        'abcdefg',
        7,
        {
          recordWritten: (n) => {
            writtenCount += n;
          },
          assertAvailableAsync: async () => {},
          release: () => {
            released += 1;
          },
        },
        undefined,
        'replace'
      )
    ).rejects.toThrow('synthetic-file-sync');
    expect(writtenCount).toBe(7);
    expect(released).toBe(1);
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(readdirSync(dir)).toEqual(['doc.txt']);

    // Denied cleanup retains reservation and keeps temp file visible for recovery.
    released = 0;
    hooks.onRm = () => {
      throw new Error('synthetic-cleanup-denied');
    };
    await expect(
      writeCanonicalFileAtomicAsync(
        target,
        'updated',
        7,
        {
          recordWritten: () => {},
          assertAvailableAsync: async () => {},
          release: () => {
            released += 1;
          },
        },
        undefined,
        'replace'
      )
    ).rejects.toThrow('synthetic-cleanup-denied');
    expect(released).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toHaveLength(1);
    for (const tmp of readdirSync(dir).filter((name) => name.endsWith('.tmp'))) {
      rmSync(join(dir, tmp), { force: true });
    }

    // Post-rename directory sync failure wraps cause in CanonicalPublicationError and keeps new target.
    hooks.onRm = null;
    released = 0;
    hooks.onOpen = (openedPath, handle) => {
      if (openedPath === dir) {
        handle.sync = async () => {
          throw new Error('synthetic-dir-sync');
        };
      }
    };
    await expect(
      writeCanonicalFileAtomicAsync(
        target,
        'published',
        9,
        {
          recordWritten: () => {},
          assertAvailableAsync: async () => {},
          release: () => {
            released += 1;
          },
        },
        undefined,
        'replace'
      )
    ).rejects.toBeInstanceOf(CanonicalPublicationError);
    expect(released).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('published');
  });

  it('B1: releases reservation when an early failure happens before open inside writeCanonicalFileAtomicAsync', async () => {
    const dir = createTempDir('b1-pre-open-release-');
    const target = join(dir, 'record.json');
    const controller = new AbortController();
    controller.abort(new Error('aborted-before-open'));

    let releasedAtomic = 0;
    await expect(
      writeCanonicalFileAtomicAsync(
        target,
        'hello',
        5,
        {
          recordWritten: () => {},
          assertAvailableAsync: async () => {},
          release: () => {
            releasedAtomic += 1;
          },
        },
        undefined,
        'create',
        controller.signal
      )
    ).rejects.toThrow('aborted-before-open');
    expect(releasedAtomic).toBe(1);
    expect(existsSync(target)).toBe(false);

    // Name-generation failure inside writeCanonicalFileAtomicAsync must also release once and create no target.
    let releasedUuid = 0;
    const uuidError = new Error('synthetic-uuid-failure');
    hooks.onRandomUUID = () => {
      throw uuidError;
    };
    try {
      await expect(
        writeCanonicalFileAtomicAsync(
          target,
          'hello',
          5,
          {
            recordWritten: () => {},
            assertAvailableAsync: async () => {},
            release: () => {
              releasedUuid += 1;
            },
          },
          undefined,
          'create'
        )
      ).rejects.toBe(uuidError);
    } finally {
      hooks.onRandomUUID = null;
    }
    expect(releasedUuid).toBe(1);
    expect(existsSync(target)).toBe(false);
  });

  it.each([undefined, 131_072])(
    'refuses an async in-place replacement before the second read even when identity, size, and timestamps agree (expectedBytes=%s)',
    async (expectedBytes) => {
      const dir = createTempDir('async-same-time-overwrite-');
      const target = join(dir, 'record.bin');
      const size = 131_072;
      writeFileSync(target, Buffer.alloc(size, 0x41));

      let readCalls = 0;
      let overwrote = false;
      let closed = false;
      let pinnedStat: {
        mtimeNs: bigint;
        ctimeNs: bigint;
        mtimeMs: bigint;
        ctimeMs: bigint;
      } | null = null;

      hooks.onOpen = (openedPath, handle) => {
        if (openedPath !== target) return;
        const realRead = handle.read.bind(handle);
        const realStat = handle.stat.bind(handle);
        const realClose = handle.close.bind(handle);
        handle.stat = (async (...args: Parameters<typeof realStat>) => {
          const stat = await realStat(...args);
          if ('mtimeNs' in stat) {
            if (!pinnedStat) {
              pinnedStat = {
                mtimeNs: stat.mtimeNs,
                ctimeNs: stat.ctimeNs,
                mtimeMs: stat.mtimeMs,
                ctimeMs: stat.ctimeMs,
              };
              return stat;
            }
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, pinnedStat);
          }
          return stat;
        }) as typeof handle.stat;
        handle.read = (async (...args: Parameters<typeof realRead>) => {
          readCalls += 1;
          if (readCalls === 2 && !overwrote) {
            overwrote = true;
            const fd = openSync(target, 'r+');
            try {
              writeSync(fd, Buffer.alloc(size, 0x42), 0, size, 0);
            } finally {
              closeSync(fd);
            }
          }
          return realRead(...args);
        }) as typeof handle.read;
        handle.close = (async () => {
          closed = true;
          return realClose();
        }) as typeof handle.close;
      };

      await expect(readCanonicalFileAsync(target, expectedBytes)).rejects.toThrow(/changed/i);
      expect(overwrote).toBe(true);
      expect(closed).toBe(true);
      expect(readFileSync(target)).toEqual(Buffer.alloc(size, 0x42));
    }
  );

  it.each([undefined, 131_072])(
    'completes an unchanged async file after a short first read and closes the handle (expectedBytes=%s)',
    async (expectedBytes) => {
      const dir = createTempDir('async-short-read-control-');
      const target = join(dir, 'stable.bin');
      const expected = Buffer.concat([Buffer.alloc(65_536, 0x41), Buffer.alloc(65_536, 0x42)]);
      writeFileSync(target, expected);

      let cappedFirstRead = false;
      let closed = false;
      hooks.onOpen = (openedPath, handle) => {
        if (openedPath !== target) return;
        const realRead = handle.read.bind(handle);
        const realClose = handle.close.bind(handle);
        handle.read = (async (...args: Parameters<typeof realRead>) => {
          const nextArgs = [...args] as unknown[];
          if (!cappedFirstRead && typeof nextArgs[2] === 'number') {
            cappedFirstRead = true;
            nextArgs[2] = Math.min(nextArgs[2], 2);
          }
          return (realRead as (...callArgs: unknown[]) => ReturnType<typeof realRead>)(...nextArgs);
        }) as typeof handle.read;
        handle.close = (async () => {
          closed = true;
          return realClose();
        }) as typeof handle.close;
      };

      const bytes = await readCanonicalFileAsync(target, expectedBytes);
      expect(cappedFirstRead).toBe(true);
      expect(closed).toBe(true);
      expect(bytes).toEqual(expected);
    }
  );
});
