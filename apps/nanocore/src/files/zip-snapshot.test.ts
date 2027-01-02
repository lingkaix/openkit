import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZipFile } from 'yauzl';
import { FileStorageAdmission, type FileStorageReservation } from './file-admission.js';
import { ArtifactPayloadCleanupError } from './file-payload.js';
import { stageZipSnapshot, ZipExtractionBudget } from './zip-snapshot.js';

const fsHooks = vi.hoisted(() => ({
  defaultOpen: undefined as undefined | typeof import('node:fs/promises').open,
  defaultRm: undefined as undefined | typeof import('node:fs/promises').rm,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsHooks.defaultOpen = actual.open;
  fsHooks.defaultRm = actual.rm;
  return { ...actual, open: vi.fn(actual.open), rm: vi.fn(actual.rm) };
});

/** Frozen parser bytes and expected dispositions prepared before production implementation. */
const corpus = JSON.parse(
  readFileSync(
    new URL('../../../../tests/fixtures/large-context/cases.json', import.meta.url),
    'utf8'
  )
) as {
  archives: Array<{
    id: string;
    base64: string;
    expected: string;
    entries: Array<{ name: string; actualSize: number; bodySha256: string }>;
  }>;
};
const roots: Array<{ root: string; reservation?: FileStorageReservation }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(open).mockReset();
  if (fsHooks.defaultOpen) vi.mocked(open).mockImplementation(fsHooks.defaultOpen);
  vi.mocked(rm).mockReset();
  if (fsHooks.defaultRm) vi.mocked(rm).mockImplementation(fsHooks.defaultRm);
  await Promise.all(
    roots.splice(0).map(async ({ root, reservation }) => {
      await rm(root, { recursive: true, force: true });
      reservation?.release();
    })
  );
});

/** Keeps hostile bytes and every extraction attempt within one disposable filesystem. */
async function fixture(id: string) {
  const root = await mkdtemp(join(tmpdir(), 'artifact-zip-'));
  const cleanup: (typeof roots)[number] = { root };
  roots.push(cleanup);
  const workspaceRoot = join(root, 'workspaces', 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  const archivePath = join(root, 'original.zip');
  const item = corpus.archives.find((entry) => entry.id === id)!;
  const original = Buffer.from(item.base64, 'base64');
  await writeFile(archivePath, original);
  // Isolate parser checks from host free space; extraction still uses real filesystem writes.
  const reservation = new FileStorageAdmission(
    root,
    () => 0n,
    () => 4_000_000_000n
  ).reserve({
    stagingBytes: 0n,
    extractionBytes: 4_000_000_000n,
    derivativeBytes: 0n,
    publicationBytes: 0n,
  });
  cleanup.reservation = reservation;
  return {
    root,
    workspaceRoot,
    archivePath,
    original,
    budget: new ZipExtractionBudget(),
    reservation,
  };
}

describe('bounded ZIP folder snapshots', () => {
  it.each(['valid-empty', 'valid-file', 'compressed'])(
    'extracts %s without changing its original',
    async (id) => {
      const state = await fixture(id);
      const staged = await stageZipSnapshot(state);
      expect(await readFile(state.archivePath)).toEqual(state.original);
      if (id === 'valid-empty') expect(staged.files).toEqual([]);
      else {
        expect(staged.files).toHaveLength(1);
        const file = staged.files[0]!;
        const expected = corpus.archives.find((entry) => entry.id === id)!.entries[0]!;
        const bytes = await readFile(join(staged.root, file.relativePath));
        expect(file).toEqual({
          relativePath: expected.name,
          byteLength: expected.actualSize,
          contentDigest: expected.bodySha256,
        });
        expect(bytes.length).toBe(expected.actualSize);
        expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(
          expected.bodySha256
        );
      }
      await staged.remove();
      expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
    }
  );

  it.each(
    corpus.archives.filter((entry) => !['valid', 'no-automatic-recursion'].includes(entry.expected))
  )('refuses the frozen $id archive and publishes no partial tree', async ({ id }) => {
    const state = await fixture(id);
    await expect(stageZipSnapshot(state)).rejects.toThrow();
    expect(await readFile(state.archivePath)).toEqual(state.original);
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
    expect(await readdir(state.root)).toEqual(['original.zip', 'workspaces']);
  });

  it('owns source errors and closes the source when cancellation wins during destination open', async () => {
    const state = await fixture('valid-file');
    const controller = new AbortController();
    let releaseOpen!: () => void;
    let reachedOpen!: () => void;
    const entered = new Promise<void>((resolve) => {
      reachedOpen = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let source!: Readable;
    const actualSource = ZipFile.prototype.openReadStreamPromise;
    vi.spyOn(ZipFile.prototype, 'openReadStreamPromise').mockImplementationOnce(async function (
      this: ZipFile,
      entry,
      options
    ) {
      source = await actualSource.call(this, entry, options);
      return source;
    });
    vi.mocked(open).mockImplementation(async (...args) => {
      if (typeof args[1] === 'number' && args[1] & constants.O_WRONLY) {
        reachedOpen();
        await gate;
      }
      return actualFs.open(...args);
    });
    const work = stageZipSnapshot({ ...state, budget: new ZipExtractionBudget(controller.signal) });
    const refused = expect(work).rejects.toThrow();
    await entered;
    const ownedErrorHandlers = source.listenerCount('error');
    // Keep a failed regression from terminating the test process before reporting its assertion.
    source.on('error', () => {});
    controller.abort(new Error('cancelled during destination open'));
    releaseOpen();
    await refused;
    expect(ownedErrorHandlers).toBeGreaterThan(0);
    expect(source.destroyed).toBe(true);
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it('destroys a source acquired after cancellation without leaving an extraction directory', async () => {
    const state = await fixture('valid-file');
    const controller = new AbortController();
    let releaseSource!: (source: Readable) => void;
    let reachedSource!: () => void;
    const entered = new Promise<void>((resolve) => {
      reachedSource = resolve;
    });
    vi.spyOn(ZipFile.prototype, 'openReadStreamPromise').mockImplementationOnce(() => {
      reachedSource();
      return new Promise<Readable>((resolve) => {
        releaseSource = resolve;
      });
    });
    const work = stageZipSnapshot({ ...state, budget: new ZipExtractionBudget(controller.signal) });
    const refused = expect(work).rejects.toThrow();
    await entered;
    controller.abort(new Error('cancelled during source acquisition'));
    await refused;
    const lateSource = Readable.from([Buffer.from('late bytes')]);
    releaseSource(lateSource);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(lateSource.destroyed).toBe(true);
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it('retains a nested archive as an ordinary file without recursive extraction', async () => {
    const state = await fixture('nested');
    const staged = await stageZipSnapshot(state);
    expect(staged.files).toHaveLength(1);
    expect(staged.files[0]?.relativePath).toMatch(/\.zip$/);
    expect(await readdir(staged.root)).toHaveLength(1);
    await staged.remove();
  });

  it('refuses actual expansion above the shared budget despite an otherwise valid archive', async () => {
    const state = await fixture('compressed');
    state.budget.consume(4_000_000_000);
    await expect(stageZipSnapshot(state)).rejects.toThrow('expansion byte limit');
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it('counts real parser entries against the cumulative entry limit', async () => {
    const state = await fixture('valid-file');
    for (let entry = 0; entry < 100_000; entry += 1) state.budget.admitEntry('x');
    await expect(stageZipSnapshot(state)).rejects.toThrow('entry or inventory');
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it('admits exactly the byte ceiling and refuses one additional expanded byte', () => {
    const budget = new ZipExtractionBudget();
    budget.consume(3_999_999_999);
    budget.consume(1);
    expect(() => budget.consume(1)).toThrow('expansion byte limit');
  });

  it('accepts ZIP64 directory framing while measuring actual member bytes', async () => {
    const state = await fixture('valid-file');
    const end = state.original.lastIndexOf(Buffer.from('504b0506', 'hex'));
    const legacy = Buffer.from(state.original.subarray(end));
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(1n, 24);
    record.writeBigUInt64LE(1n, 32);
    record.writeBigUInt64LE(BigInt(legacy.readUInt32LE(12)), 40);
    record.writeBigUInt64LE(BigInt(legacy.readUInt32LE(16)), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(end), 8);
    locator.writeUInt32LE(1, 16);
    legacy.writeUInt16LE(0xffff, 8);
    legacy.writeUInt16LE(0xffff, 10);
    legacy.writeUInt32LE(0xffffffff, 12);
    legacy.writeUInt32LE(0xffffffff, 16);
    const original = Buffer.concat([state.original.subarray(0, end), record, locator, legacy]);
    await writeFile(state.archivePath, original);
    const staged = await stageZipSnapshot(state);
    expect(staged.files).toMatchObject([{ relativePath: 'note.txt', byteLength: 9 }]);
    expect(await readFile(state.archivePath)).toEqual(original);
    await staged.remove();
  });

  it('rejects an understated central-directory entry count instead of claiming an empty folder', async () => {
    const state = await fixture('valid-file');
    const forged = Buffer.from(state.original);
    const end = forged.lastIndexOf(Buffer.from('504b0506', 'hex'));
    forged.writeUInt16LE(0, end + 8);
    forged.writeUInt16LE(0, end + 10);
    await writeFile(state.archivePath, forged);
    await expect(stageZipSnapshot(state)).rejects.toThrow();
    expect(await readFile(state.archivePath)).toEqual(forged);
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it.each([0x1, 0x40, 0x2000])(
    'rejects encrypted or masked entry flags %i before extraction',
    async (flag) => {
      const state = await fixture('valid-file');
      const encrypted = Buffer.from(state.original);
      const central = encrypted.indexOf(Buffer.from('504b0102', 'hex'));
      encrypted.writeUInt16LE(encrypted.readUInt16LE(6) | flag, 6);
      encrypted.writeUInt16LE(encrypted.readUInt16LE(central + 8) | flag, central + 8);
      await writeFile(state.archivePath, encrypted);
      // Exhaust the extraction byte budget and zero-byte disk reservation so any attempt to stream or write member bytes fails with a budget or capacity error before late flag checks run.
      state.budget.consume(4_000_000_000);
      const zeroWriteReservation = new FileStorageAdmission(
        state.root,
        () => 0n,
        () => 0n
      ).reserve({
        stagingBytes: 0n,
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: 0n,
      });
      try {
        const error = await stageZipSnapshot({
          ...state,
          reservation: zeroWriteReservation,
        }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(message).not.toMatch(/expansion byte limit|Storage capacity/i);
        if (flag === 0x2000) {
          expect(message).toBe('The ZIP entry type is unsupported.');
        }
      } finally {
        zeroWriteReservation.release();
      }
      expect(await readFile(state.archivePath)).toEqual(encrypted);
      expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
    }
  );

  it.each([0x08, 0x40, 0x400, 0x10])(
    'rejects DOS volume, device, reparse or mismatched directory attributes %i',
    async (attribute) => {
      const state = await fixture('valid-file');
      const special = Buffer.from(state.original);
      const central = special.indexOf(Buffer.from('504b0102', 'hex'));
      special.writeUInt32LE((special.readUInt32LE(central + 38) | attribute) >>> 0, central + 38);
      await writeFile(state.archivePath, special);
      await expect(stageZipSnapshot(state)).rejects.toThrow();
      expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
    }
  );

  it('rejects a source rewritten during extraction even when its final bytes match', async () => {
    const state = await fixture('valid-file');
    const actual = ZipFile.prototype.openReadStreamPromise;
    vi.spyOn(ZipFile.prototype, 'openReadStreamPromise').mockImplementationOnce(async function (
      this: ZipFile,
      entry,
      options
    ) {
      const stream = await actual.call(this, entry, options);
      await writeFile(state.archivePath, state.original);
      return stream;
    });
    await expect(stageZipSnapshot(state)).rejects.toThrow('changed during extraction');
    expect(await readFile(state.archivePath)).toEqual(state.original);
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it('shares the actual streamed expansion budget with a further explicit nested extraction', async () => {
    const state = await fixture('nested');
    const nestedLength = corpus.archives.find((entry) => entry.id === 'nested')!.entries[0]!
      .actualSize;
    // The frozen inner note contains six bytes; only five expanded bytes remain.
    state.budget.consume(4_000_000_000 - nestedLength - 5);
    const outer = await stageZipSnapshot(state);
    expect(outer.files).toHaveLength(1);
    await expect(
      stageZipSnapshot({ ...state, archivePath: join(outer.root, outer.files[0]!.relativePath) })
    ).rejects.toThrow('expansion byte limit');
    expect(await readFile(state.archivePath)).toEqual(state.original);
    await outer.remove();
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
  });

  it('refuses cancellation before creating extraction staging', async () => {
    const state = await fixture('compressed');
    const controller = new AbortController();
    controller.abort();
    await expect(
      stageZipSnapshot({ ...state, budget: new ZipExtractionBudget(controller.signal) })
    ).rejects.toThrow();
    expect(await readdir(join(state.root, 'workspaces'))).toEqual(['workspace']);
  });

  it('A5: removes extraction staging when source handle close fails after physical close and preserves all causes on cleanup failure', async () => {
    const state = await fixture('valid-file');
    const realOpen = fsHooks.defaultOpen!;
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (String(args[0]) === state.archivePath) {
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await realClose();
          throw new Error('EIO: zip source close failed');
        });
      }
      return handle;
    });

    await expect(stageZipSnapshot(state)).rejects.toThrow('EIO: zip source close failed');
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);

    // When both handle close and stage removal fail, ArtifactPayloadCleanupError preserves all causes.
    const state2 = await fixture('valid-file');
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (String(args[0]) === state2.archivePath) {
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await realClose();
          throw new Error('EIO: zip source close failed again');
        });
      }
      return handle;
    });
    const realRm = fsHooks.defaultRm!;
    vi.mocked(rm).mockImplementation(async (...args) => {
      if (String(args[0]).includes('/zip-')) {
        throw new Error('EACCES: stage removal denied');
      }
      return realRm(...args);
    });

    const caught = await stageZipSnapshot(state2).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ArtifactPayloadCleanupError);
    const cleanupError = caught as ArtifactPayloadCleanupError;
    const aggregate = cleanupError.cause as AggregateError;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect(aggregate.errors.map((cause) => (cause instanceof Error ? cause.message : ''))).toEqual([
      'EIO: zip source close failed again',
      'EACCES: stage removal denied',
    ]);
  });

  it('A5/B1: preserves secondary source close failure alongside primary error when stage removal succeeds without signaling unproved cleanup', async () => {
    const state = await fixture('valid-file');
    const realOpen = fsHooks.defaultOpen!;
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (String(args[0]) === state.archivePath) {
        vi.spyOn(handle, 'stat').mockRejectedValueOnce(new Error('source metadata failed'));
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await realClose();
          throw new Error('source close failed');
        });
      }
      return handle;
    });

    const caught = await stageZipSnapshot(state).catch((error: unknown) => error);
    expect(await readdir(join(state.root, 'workspaces', '.staging'))).toEqual([]);
    expect(caught).toBeInstanceOf(AggregateError);
    expect(caught).not.toBeInstanceOf(ArtifactPayloadCleanupError);
    expect(
      (caught as AggregateError).errors.map((cause) =>
        cause instanceof Error ? cause.message : ''
      )
    ).toEqual(['source metadata failed', 'source close failed']);
  });
});
