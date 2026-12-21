import { createHash } from 'node:crypto';
import { closeSync, openSync, writeSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishImmutableProductJson } from './immutable-content.js';
import { readImmutableContentBytesAsync } from './immutable-content-read.js';

const value = { kind: 'test' };
const bytes = JSON.stringify(value);
const relativePath = `sha256/${createHash('sha256').update(bytes).digest('hex')}`;

describe('P02 private bootstrap publication', () => {
  let root: string;
  let mount: { root: string; knowledgeBaseId: null; mount: string };
  const publish = () =>
    publishImmutableProductJson(mount, { kind: 'server' }, join(root, 'stages'), value);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'immutable-port-'));
    mount = { root: join(root, 'content'), knowledgeBaseId: null, mount: 'backend-evidence' };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });

  it('publishes exact bytes before returning their reference', async () => {
    const result = await publish();
    expect(result.reference.locator.path).toBe(relativePath);
    await expect(readFile(join(mount.root, relativePath), 'utf8')).resolves.toBe(bytes);
  });

  it('does not acknowledge or overwrite a conflicting immutable winner', async () => {
    await mkdir(join(mount.root, 'sha256'), { recursive: true });
    const winner = join(mount.root, relativePath);
    await writeFile(winner, 'inconsistent winner', { mode: 0o444 });

    await expect(publish()).rejects.toThrow(
      'Private bootstrap content publication did not acknowledge durable bytes.'
    );
    await expect(readFile(winner, 'utf8')).resolves.toBe('inconsistent winner');
  });

  it('preserves the publisher error as the cause of a failed bootstrap publication', async () => {
    await mkdir(join(mount.root, 'sha256'), { recursive: true });
    await writeFile(join(mount.root, relativePath), Buffer.alloc(Buffer.byteLength(bytes)), {
      mode: 0o444,
    });

    await expect(publish()).rejects.toHaveProperty(
      'cause.message',
      'Immutable content winner digest does not match.'
    );
  });

  it('reads exact published immutable bytes off-loop via readImmutableContentBytesAsync', async () => {
    const published = await publish();
    const readBack = await readImmutableContentBytesAsync(
      mount,
      { kind: 'server' },
      { reference: published.reference, byteLength: Buffer.byteLength(bytes) },
      1024
    );
    expect(Buffer.from(readBack).toString('utf8')).toBe(bytes);
  });

  it('R1 A2: refuses a whole-object readImmutableContentBytesAsync when one byte is appended after initial stat', async () => {
    const published = await publish();
    const targetPath = join(mount.root, relativePath);
    const realOpen = fsPromises.open.bind(fsPromises);
    let appended = false;
    vi.spyOn(fsPromises, 'open').mockImplementation((async (...args) => {
      const handle = await realOpen(...args);
      if (String(args[0]) === targetPath && !appended) {
        const realRead = handle.read.bind(handle);
        handle.read = (async (...readArgs: Parameters<typeof realRead>) => {
          if (!appended) {
            appended = true;
            const { chmodSync } = await import('node:fs');
            chmodSync(targetPath, 0o600);
            const fd = openSync(targetPath, 'a');
            try {
              writeSync(fd, Buffer.from('!'));
            } finally {
              closeSync(fd);
            }
          }
          return realRead(...readArgs);
        }) as typeof handle.read;
      }
      return handle;
    }) as typeof fsPromises.open);
    syncBuiltinESMExports();

    await expect(
      readImmutableContentBytesAsync(
        mount,
        { kind: 'server' },
        { reference: published.reference, byteLength: Buffer.byteLength(bytes) },
        1024
      )
    ).rejects.toThrow('Control product immutable size is recovery_required.');
    expect(appended).toBe(true);
  });
});
