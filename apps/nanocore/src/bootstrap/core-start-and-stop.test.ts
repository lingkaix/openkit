// openkit-test-platform: posix
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  copyRoot,
  disposeCores,
  fixtureRoot,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';

afterEach(stopCaseCores);

afterAll(disposeCores);

/** Starts one Core on a new Data Root, stops it, and returns that root. */
async function stoppedRoot(): Promise<string> {
  const dataRoot = join(await fixtureRoot(), 'data');
  const core = await startCore({ dataRoot });
  expect(await core.stop()).toBe(0);
  return dataRoot;
}

describe('one Data Root has one running Core', () => {
  it('refuses a second process and leaves the first one serving', async () => {
    const dataRoot = join(await fixtureRoot(), 'data');
    const first = await startCore({ dataRoot });

    await expect(startCore({ dataRoot })).rejects.toThrow('instance-lock');

    expect((await first.request('/api/health', { method: 'GET' })).status).toBe(200);
    expect(await first.stop()).toBe(0);
  });

  it('releases the Data Root on an ordinary stop and after a crash', async () => {
    const dataRoot = await stoppedRoot();

    const second = await startCore({ dataRoot });
    await second.kill();

    const third = await startCore({ dataRoot });
    expect(await third.stop()).toBe(0);
  });
});

describe('Core serves only from readable storage', () => {
  it('stops the start when the Core database is damaged', async () => {
    const dataRoot = await copyRoot(await stoppedRoot());
    const names = await readdir(dataRoot, { recursive: true });
    const [database] = names.filter((name) => /(^|\/)core\.(sqlite|db)$/.test(name));
    if (!database) throw new Error(`No Core database in ${names.join(', ')}`);
    const file = await open(join(dataRoot, database), 'r+');
    const { size } = await file.stat();
    // Keep the first page, so that the file still opens as a database.
    await file.write(Buffer.alloc(size - 4096, 0xa5), 0, size - 4096, 4096);
    await file.close();

    await expect(startCore({ dataRoot })).rejects.toThrow('did not become healthy');
  });
});
