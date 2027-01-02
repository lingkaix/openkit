// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import {
  FileWorkerError,
  fileWorkerRemoveDerivedTree,
  fileWorkerWriteDerivedTexts,
  shutdownFileWorker,
} from './file-worker-client.js';

afterAll(async () => {
  await shutdownFileWorker();
});

function entry(name: string, text: string) {
  return {
    name,
    text,
    byteLength: Buffer.byteLength(text, 'utf8'),
    contentDigest: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

it('writes a batch of derived texts in one worker call and removes the call directory cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-worker-derived-batch-'));
  try {
    const dir = join(root, 'call-1');
    const files = Array.from({ length: 60 }, (_, index) =>
      entry(`file-${index}.txt`, `Payload ${index}: ${'alpha '.repeat(64)}\n`)
    );
    const outcomes = await fileWorkerWriteDerivedTexts({
      directory: dir,
      deadlineAt: Date.now() + 30_000,
      files,
    });
    expect(outcomes).toHaveLength(files.length);
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    for (const file of files) {
      expect(readFileSync(join(dir, file.name), 'utf8')).toBe(file.text);
    }
    await fileWorkerRemoveDerivedTree(dir);
    expect(existsSync(dir)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('degrades duplicate names and expired deadlines per entry without failing healthy neighbors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-worker-derived-degrade-'));
  try {
    const dir = join(root, 'call-dup');
    const first = entry('dup.txt', 'first body\n');
    const second = entry('dup.txt', 'second body\n');
    const neighbor = entry('ok.txt', 'healthy neighbor\n');
    const outcomes = await fileWorkerWriteDerivedTexts({
      directory: dir,
      deadlineAt: Date.now() + 30_000,
      files: [first, second, neighbor],
    });
    expect(outcomes).toEqual([
      { ok: true },
      { ok: false, code: 'storage_capacity_unavailable' },
      { ok: true },
    ]);
    expect(readFileSync(join(dir, 'dup.txt'), 'utf8')).toBe(first.text);
    expect(readFileSync(join(dir, 'ok.txt'), 'utf8')).toBe(neighbor.text);

    const expiredDir = join(root, 'call-expired');
    const expired = await fileWorkerWriteDerivedTexts({
      directory: expiredDir,
      deadlineAt: Date.now() - 1,
      files: [entry('a.txt', 'a'), entry('b.txt', 'b')],
    });
    expect(expired).toEqual([
      { ok: false, code: 'storage_capacity_unavailable' },
      { ok: false, code: 'storage_capacity_unavailable' },
    ]);
    expect(readdirSync(expiredDir)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('fails fast on content conflict or invalid UTF-8 without writing later entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-worker-derived-failfast-'));
  try {
    const conflictDir = join(root, 'call-conflict');
    const good = entry('01-good.txt', 'valid text\n');
    const badDigest = { ...entry('02-bad.txt', 'tampered text\n'), contentDigest: '0'.repeat(64) };
    const afterBad = entry('03-after.txt', 'must not be written\n');
    await expect(
      fileWorkerWriteDerivedTexts({
        directory: conflictDir,
        deadlineAt: Date.now() + 30_000,
        files: [good, badDigest, afterBad],
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof FileWorkerError && error.code === 'conflict'
    );
    expect(existsSync(join(conflictDir, afterBad.name))).toBe(false);

    const invalidDir = join(root, 'call-invalid');
    const loneSurrogate = '\uD800';
    await expect(
      fileWorkerWriteDerivedTexts({
        directory: invalidDir,
        deadlineAt: Date.now() + 30_000,
        files: [
          good,
          {
            name: '02-surrogate.txt',
            text: loneSurrogate,
            byteLength: Buffer.byteLength(loneSurrogate, 'utf8'),
            contentDigest: createHash('sha256').update(loneSurrogate, 'utf8').digest('hex'),
          },
          afterBad,
        ],
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof FileWorkerError && error.code === 'invalid_request'
    );
    expect(existsSync(join(invalidDir, afterBad.name))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('stops a running derived-text batch cooperatively on abort and cleans up with no leftover files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-worker-derived-abort-'));
  try {
    const dir = join(root, 'call-abort');
    // Pre-aborted signal must reject before creating the directory.
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Cancelled before start', 'AbortError'));
    await expect(
      fileWorkerWriteDerivedTexts(
        {
          directory: dir,
          deadlineAt: Date.now() + 30_000,
          files: [entry('pre.txt', 'never created')],
        },
        preAborted.signal
      )
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof FileWorkerError && error.code === 'io_error'
    );
    expect(existsSync(dir)).toBe(false);

    // Mid-batch abort fires only after at least one file is written, proving cooperative cancellation inside the loop.
    const midDir = join(root, 'call-mid-abort');
    const bigBody = `${'large derived body line\n'.repeat(4000)}`;
    const files = Array.from({ length: 240 }, (_, index) =>
      entry(`big-${String(index).padStart(3, '0')}.txt`, `${index}\n${bigBody}`)
    );
    const controller = new AbortController();
    const pending = fileWorkerWriteDerivedTexts(
      {
        directory: midDir,
        deadlineAt: Date.now() + 30_000,
        files,
      },
      controller.signal
    );
    const startedDeadline = Date.now() + 10_000;
    while (!(existsSync(midDir) && readdirSync(midDir).length > 0)) {
      if (Date.now() > startedDeadline) {
        throw new Error('Timed out waiting for derived-text batch to begin writing.');
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    controller.abort(new DOMException('Cancelled mid-batch', 'AbortError'));
    await expect(pending).rejects.toSatisfy(
      (error: unknown) => error instanceof FileWorkerError && error.code === 'io_error'
    );
    const writtenCount = existsSync(midDir) ? readdirSync(midDir).length : 0;
    expect(writtenCount).toBeGreaterThan(0);
    expect(writtenCount).toBeLessThan(files.length);
    await fileWorkerRemoveDerivedTree(midDir);
    expect(existsSync(midDir)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
