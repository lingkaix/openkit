// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, startCore } from '../test-support/core-process.js';

/**
 * Data Roots that the named releases wrote themselves, in local mode on an empty directory.
 * Their public operations created one Workspace, one Thread and one Material before an ordinary stop.
 * The archives leave out the logs and the sample hooks of Git.
 */
const ARCHIVES = fileURLToPath(new URL('../test-support/older-data-roots/', import.meta.url));

/** Every file under one directory with the digest of its bytes. */
async function digests(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path.slice(root.length)] = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  }
  return files;
}

describe('a Data Root that an older release wrote', () => {
  let parent: string;

  beforeAll(async () => {
    parent = await mkdtemp(join(tmpdir(), 'openkit-older-data-'));
  });

  afterAll(async () => {
    await disposeCores();
    await rm(parent, { recursive: true, force: true });
  });

  it.each(['v0.1.1', 'v0.2.0-rc.4'])(
    'is refused at the start and keeps every byte, for %s',
    async (release) => {
      // A-EVO-26, A-EVO-27
      const dataRoot = join(parent, release);
      await mkdir(dataRoot);
      await promisify(execFile)('tar', [
        '-xzf',
        join(ARCHIVES, `${release}.tar.gz`),
        '-C',
        dataRoot,
      ]);
      const before = await digests(dataRoot);
      expect(Object.keys(before)).toContain('/server/db/core.sqlite');

      const bootErr = await startCore({ dataRoot }).catch((error: unknown) => error);
      expect(bootErr).toBeInstanceOf(Error);
      expect((bootErr as Error).message).toContain('cannot open the Core database');
      expect((bootErr as Error).message).toContain('database was not changed');
      expect((bootErr as Error).message).toContain('0.1.x');
      expect((bootErr as Error).message).toContain('empty Data Root');
      expect((bootErr as Error).message).toContain('may be damaged');
      expect(await digests(dataRoot)).toEqual(before);
    }
  );
});
