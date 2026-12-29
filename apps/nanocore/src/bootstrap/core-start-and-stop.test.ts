// openkit-test-platform: posix
import { open, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { copyRoot, disposeCores, fixtureRoot, startCore } from '../test-support/core-process.js';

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

    await expect(startCore({ dataRoot })).rejects.toThrow('already locked');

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

/**
 * Runs before Core and adds one more module after those of the composition. So the cases need no
 * module of a certain feature. `members` is the source of its `start` and `stop`.
 */
function withLastModule(members: string): string {
  const composition = (real: string) => `
import { existsSync, writeFileSync } from 'node:fs';
import { composeCore as compose } from ${real};
export * from ${real};
const last = { owner: 'Last', ${members} };
export function composeCore(...input) {
  const core = compose(...input);
  return { ...core, modules: [...core.modules, last] };
}`;
  const source = `
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, next) {
    if (url.includes('/node_modules/') || !url.endsWith('/compose.js')) return next(url, context);
    const real = JSON.stringify(url + '?real');
    const source = ${JSON.stringify(composition('REAL'))}.replaceAll('REAL', () => real);
    return { format: 'module', shortCircuit: true, source };
  },
});`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

async function waitForFile(path: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe('Core says healthy only after every module has started', () => {
  it('answers 503 starting and refuses mutating product work while a module start is held, then answers ok', async () => {
    const dataRoot = await copyRoot(await stoppedRoot());
    const controlDir = await fixtureRoot();
    const heldFile = join(controlDir, 'module-start-held');
    const releaseFile = join(controlDir, 'module-start-release');
    const core = await startCore({
      dataRoot,
      waitFor: 'listening',
      env: {
        NODE_OPTIONS: withLastModule(`async start() {
          writeFileSync(${JSON.stringify(heldFile)}, 'held');
          while (!existsSync(${JSON.stringify(releaseFile)})) await new Promise((next) => setTimeout(next, 10));
        }`),
      },
    });

    try {
      await waitForFile(heldFile);

      for (const path of ['/api/health', '/health']) {
        const reply = await core.request(path, { method: 'GET' });
        expect(reply.status, path).toBe(503);
        expect(reply.body, path).toEqual({ status: 'starting', service: 'nanocore' });
      }

      const refusedWork = await core.call('workspace.create', { name: 'Too Early' });
      expect(refusedWork.status).toBe(503);
      expect(refusedWork.body).toMatchObject({ code: 'product_work_unavailable' });

      const startingDiag = await core.call('diagnostics.app', {});
      expect(startingDiag.status).toBe(200);
      expect(startingDiag.body.boot.acceptingProductWork).toBe(false);
      expect(startingDiag.body.boot.subsystems.scheduler.reasons).toContainEqual(
        expect.objectContaining({ code: 'startup.in_progress', blocks: ['product_work'] })
      );

      await writeFile(releaseFile, 'go');

      const deadline = Date.now() + 15_000;
      let health = await core.request('/api/health', { method: 'GET' });
      while (health.status !== 200 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        health = await core.request('/api/health', { method: 'GET' });
      }
      expect(health.status).toBe(200);
      expect(health.body).toEqual({ status: 'ok', service: 'nanocore' });

      const rootHealth = await core.request('/health', { method: 'GET' });
      expect(rootHealth.status).toBe(200);
      expect(rootHealth.body).toEqual({ status: 'ok', service: 'nanocore' });

      const readyDiag = await core.call('diagnostics.app', {});
      expect(readyDiag.status).toBe(200);
      expect(readyDiag.body.boot.acceptingProductWork).toBe(true);
      expect(
        readyDiag.body.boot.subsystems.scheduler.reasons.some(
          (reason: { code: string }) => reason.code === 'startup.in_progress'
        )
      ).toBe(false);

      const created = await core.call('workspace.create', { name: 'After Start' });
      expect(created.status).toBe(201);
    } finally {
      await writeFile(releaseFile, 'go').catch(() => undefined);
      expect(await core.stop()).toBe(0);
    }
  });

  it('stops cleanly without answering ok when SIGTERM arrives during module start', async () => {
    const dataRoot = await copyRoot(await stoppedRoot());
    const heldFile = join(await fixtureRoot(), 'module-start-held');
    const core = await startCore({
      dataRoot,
      waitFor: 'listening',
      env: {
        // The stop of the module ends its start with an error.
        NODE_OPTIONS: withLastModule(`start() {
          writeFileSync(${JSON.stringify(heldFile)}, 'held');
          return new Promise((_, reject) => { this.end = reject; });
        },
        async stop() { this.end(new Error('The start was ended by the stop.')); }`),
      },
    });

    await waitForFile(heldFile);
    expect((await core.request('/api/health', { method: 'GET' })).status).toBe(503);
    expect(await core.stop()).toBe(0);
  });

  it('ends nonzero without becoming healthy when a module start fails', async () => {
    const dataRoot = await copyRoot(await stoppedRoot());

    await expect(
      startCore({
        dataRoot,
        env: {
          NODE_OPTIONS: withLastModule(
            `async start() { throw new Error('Forced module start failure.'); }`
          ),
        },
      })
    ).rejects.toThrow(
      /^Core did not become healthy\. It ended with exit code [1-9]\d*\. .*Forced module start failure\./s
    );
  });
});
