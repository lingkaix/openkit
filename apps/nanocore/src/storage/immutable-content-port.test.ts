import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publishImmutableProductJson } from './immutable-content.js';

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
});
