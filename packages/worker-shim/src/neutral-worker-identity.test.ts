// openkit-test-platform: posix

import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  neutralWorkerIdentitySource,
  readNeutralWorkerIdentity,
} from './neutral-worker-identity.js';

const ACCEPTED_IDENTITY =
  "You are an AI worker agent that helps the user complete general tasks. Follow the user's objective, use the available instructions and tools, and do not assume the work involves software development unless the task says so.";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'neutral-identity-'));
  roots.push(root);
  return root;
}

it('reads the one accepted identity sentence', async () => {
  expect(await readNeutralWorkerIdentity()).toBe(ACCEPTED_IDENTITY);
  expect(await readFile(neutralWorkerIdentitySource(), 'utf8')).toBe(`${ACCEPTED_IDENTITY}\n`);
});

it('fails visibly when the identity source is missing', async () => {
  const root = await tempRoot();
  await expect(readNeutralWorkerIdentity(join(root, 'missing.txt'))).rejects.toThrow(
    'Neutral worker identity source is missing.'
  );
});

it('fails visibly when the identity source is unreadable', async () => {
  const root = await tempRoot();
  const source = join(root, 'identity.txt');
  await writeFile(source, `${ACCEPTED_IDENTITY}\n`);
  await chmod(source, 0);
  try {
    await expect(readNeutralWorkerIdentity(source)).rejects.toThrow(
      'Neutral worker identity source is unreadable.'
    );
  } finally {
    await chmod(source, 0o600);
  }
});

it.each(['directory', 'fifo', 'empty', 'template'] as const)(
  'fails visibly when the identity source is unsafe (%s)',
  async (kind) => {
    const root = await tempRoot();
    const source = join(root, 'identity.txt');
    if (kind === 'directory') await mkdir(source);
    if (kind === 'fifo') expect(spawnSync('/usr/bin/mkfifo', [source]).status).toBe(0);
    if (kind === 'empty') await writeFile(source, '\n');
    if (kind === 'template') await writeFile(source, 'Hello {{name}}\n');
    await expect(readNeutralWorkerIdentity(source)).rejects.toThrow(
      'Neutral worker identity source is unsafe.'
    );
  }
);

it('fails visibly when the identity source is not canonical or escapes its root', async () => {
  const root = await tempRoot();
  const outside = join(root, 'outside.txt');
  const link = join(root, 'link.txt');
  await writeFile(outside, `${ACCEPTED_IDENTITY}\n`);
  await symlink(outside, link);
  await expect(readNeutralWorkerIdentity(link)).rejects.toThrow(
    'Neutral worker identity source is not canonical.'
  );
  const nested = join(root, 'nested');
  await mkdir(nested);
  const linked = join(nested, 'linked.txt');
  await symlink(outside, linked);
  await expect(readNeutralWorkerIdentity(linked)).rejects.toThrow(
    'Neutral worker identity source is not canonical.'
  );
});
