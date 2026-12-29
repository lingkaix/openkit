// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  configuredCorePorts,
  disposeCores,
  endsWhenItsCaseEnds,
  fixtureRoot,
  freePort,
  mergeBootConfig,
  readLiveFile,
  startCore,
  walkLiveTree,
} from './core-process.js';

const APP_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CORE_PROCESS_URL = pathToFileURL(
  fileURLToPath(new URL('./core-process.ts', import.meta.url))
).href;
const OUTSIDE_HOST_URL = pathToFileURL(
  fileURLToPath(new URL('./outside-host.ts', import.meta.url))
).href;
const VITEST_BIN = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url));

async function isHealthy(core: Core): Promise<boolean> {
  return fetch(`${core.baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) }).then(
    (response) => response.ok,
    () => false
  );
}

async function hasExited(core: Core): Promise<boolean> {
  let ended = false;
  void core.exited.then(() => {
    ended = true;
  });
  await Promise.resolve();
  return ended;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

describe('core-process per-case lifecycle', () => {
  let sharedCore: Core;
  let earlierCaseCore: Core;
  let helperStopped = false;
  let coreAliveWhenHelperStopped = false;

  beforeAll(async () => {
    sharedCore = await startCore({ dataRoot: join(await fixtureRoot(), 'shared') });
  });

  afterAll(disposeCores);

  it('starts a case Core and a registered helper while a beforeAll Core runs', async () => {
    earlierCaseCore = await startCore({ dataRoot: join(await fixtureRoot(), 'case-one') });
    endsWhenItsCaseEnds(
      'test helper',
      () => !helperStopped,
      async () => {
        coreAliveWhenHelperStopped = !(await hasExited(earlierCaseCore));
        helperStopped = true;
      }
    );
    expect(await isHealthy(sharedCore)).toBe(true);
    expect(await isHealthy(earlierCaseCore)).toBe(true);
  });

  it('ends the earlier case Core and helper before the next case while keeping the beforeAll Core alive', async () => {
    expect(await hasExited(earlierCaseCore)).toBe(true);
    expect(helperStopped).toBe(true);
    expect(coreAliveWhenHelperStopped).toBe(true);
    expect(await isHealthy(sharedCore)).toBe(true);
  });

  it('fails a case whose Core ignores SIGTERM and has to be killed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openkit-core-process-hung-'));
    const pidFile = join(dir, 'core.pid');
    const fixtureFile = join(dir, 'hung-core.test.ts');
    const configFile = join(dir, 'vitest.config.mjs');
    const ignoreSigtermPreload = `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.OPENKIT_TEST_PID_FILE, String(process.pid));
const noop = () => {};
process.on('SIGTERM', noop);
for (const method of ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']) {
  const original = process[method].bind(process);
  process[method] = (event, ...rest) => (event === 'SIGTERM' ? process : original(event, ...rest));
}`;
    const preloadArg = `--import=data:text/javascript,${encodeURIComponent(ignoreSigtermPreload)}`;

    try {
      await writeFile(
        configFile,
        `export default {
  root: ${JSON.stringify(dir)},
  test: {
    include: ['hung-core.test.ts'],
    globalSetup: [],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    maxWorkers: 1,
  },
};\n`
      );
      await writeFile(
        fixtureFile,
        `import { join } from 'node:path';
import { afterAll, it } from 'vitest';
import { disposeCores, fixtureRoot, startCore } from ${JSON.stringify(CORE_PROCESS_URL)};

afterAll(disposeCores);

it('starts a Core that ignores SIGTERM', async () => {
  await startCore({
    dataRoot: join(await fixtureRoot(), 'hung'),
    env: {
      NODE_OPTIONS: ${JSON.stringify(preloadArg)},
      OPENKIT_TEST_PID_FILE: ${JSON.stringify(pidFile)},
    },
  });
});
`
      );

      const nestedEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmpdir() };
      delete nestedEnv.NODE_V8_COVERAGE;
      delete nestedEnv.OPENKIT_COVERAGE_RUN;
      const child = spawn(
        process.execPath,
        [VITEST_BIN, 'run', '--config', configFile, '--reporter=tap-flat'],
        { cwd: APP_ROOT, env: nestedEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let output = '';
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          output += String(chunk);
        });
      }
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode) => resolve(exitCode));
      });

      const corePid = Number(
        (
          await readFile(pidFile, 'utf8').catch((error) => {
            throw new Error(`Nested vitest wrote no PID file (exit=${code}):\n${output}`, {
              cause: error,
            });
          })
        ).trim()
      );
      expect(corePid).toBeGreaterThan(0);
      expect(isPidAlive(corePid)).toBe(false);
      expect(code, output).not.toBe(0);
      expect(output).toContain('did not end in time after it was asked to stop');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('disconnects an OutsideHost once when its case ends after a reconnect and clears its breakable relay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openkit-outside-host-cleanup-'));
    const slotsDir = join(dir, 'slots');
    const fixtureFile = join(dir, 'outside-host-cleanup.test.ts');
    const configFile = join(dir, 'vitest.config.mjs');

    try {
      await mkdir(slotsDir, { recursive: true });
      await writeFile(join(slotsDir, 'A.token'), 'test-host-token\n');
      await writeFile(
        configFile,
        `export default {
  root: ${JSON.stringify(dir)},
  test: {
    include: ['outside-host-cleanup.test.ts'],
    globalSetup: [],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 1,
  },
};\n`
      );
      await writeFile(
        fixtureFile,
        `import { createServer, type Http2Server, type ServerHttp2Session } from 'node:http2';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { OutsideHost } from ${JSON.stringify(OUTSIDE_HOST_URL)};

const sessions: ServerHttp2Session[] = [];
let server: Http2Server;
let port = 0;
let generation = 0;
let host: OutsideHost;
let caseEndDisconnects = 0;

beforeAll(async () => {
  server = createServer();
  server.on('session', (session) => {
    session.on('error', () => {});
    sessions.push(session);
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const path = String(headers[':path'] ?? '');
    const chunks: Buffer[] = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => {
      if (stream.destroyed || stream.closed) return;
      if (path === '/api/nanohost/transport/session/admit') {
        generation += 1;
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ connectionGeneration: generation }));
        return;
      }
      if (path === '/api/nanohost/transport/session/readiness') {
        stream.respond({ ':status': 204 });
        stream.end();
        return;
      }
      if (path === '/api/nanohost/transport/objects/exchange') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { session: unknown };
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ schemaVersion: 1, session: body.session, revision: 1, objects: [] }));
        return;
      }
      stream.respond({ ':status': 404 });
      stream.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await host?.disconnect();
  for (const session of sessions) session.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it('connects and restarts an OutsideHost without manual disconnect', async () => {
  host = new OutsideHost({ port, slots: ${JSON.stringify(slotsDir)} });
  host.canLoseNetwork = true;
  await host.connect();
  await host.restart();
  const originalDisconnect = host.disconnect.bind(host);
  host.disconnect = async () => {
    caseEndDisconnects += 1;
    return originalDisconnect();
  };
  expect(sessions).toHaveLength(2);
  expect(sessions[1]?.closed).toBe(false);
});

it('disconnected the host once at case end and cleared its breakable relay', async () => {
  expect(caseEndDisconnects).toBe(1);
  await expect.poll(() => sessions[1]?.closed).toBe(true);
  await expect(host.loseNetwork()).rejects.toThrow('This connection cannot lose its network.');
  await expect(host.disconnect()).resolves.toBeUndefined();
});
`
      );

      const nestedEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmpdir() };
      delete nestedEnv.NODE_V8_COVERAGE;
      delete nestedEnv.OPENKIT_COVERAGE_RUN;
      const child = spawn(
        process.execPath,
        [VITEST_BIN, 'run', '--config', configFile, '--reporter=tap-flat'],
        { cwd: APP_ROOT, env: nestedEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let output = '';
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk) => {
          output += String(chunk);
        });
      }
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode) => resolve(exitCode));
      });
      expect(code, output).toBe(0);

      const stuckFile = join(dir, 'stuck-helper.test.ts');
      const stuckConfig = join(dir, 'stuck-helper.config.mjs');
      await writeFile(
        stuckConfig,
        `export default {
  root: ${JSON.stringify(dir)},
  test: {
    include: ['stuck-helper.test.ts'],
    globalSetup: [],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    maxWorkers: 1,
  },
};\n`
      );
      await writeFile(
        stuckFile,
        `import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { type Core, disposeCores, endsWhenItsCaseEnds, fixtureRoot, startCore } from ${JSON.stringify(CORE_PROCESS_URL)};

let caseCore: Core;
afterAll(disposeCores);

it('leaves a helper whose stop never resolves', async () => {
  caseCore = await startCore({ dataRoot: join(await fixtureRoot(), 'stuck-helper') });
  endsWhenItsCaseEnds(
    'stalled stand-in host',
    () => true,
    () => new Promise<void>(() => {})
  );
});

it('still stopped the Core of the earlier case', async () => {
  let ended = false;
  void caseCore.exited.then(() => {
    ended = true;
  });
  await Promise.resolve();
  expect(ended).toBe(true);
});
`
      );

      const stuckChild = spawn(
        process.execPath,
        [VITEST_BIN, 'run', '--config', stuckConfig, '--reporter=tap-flat'],
        { cwd: APP_ROOT, env: nestedEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stuckOutput = '';
      for (const stream of [stuckChild.stdout, stuckChild.stderr]) {
        stream.on('data', (chunk) => {
          stuckOutput += String(chunk);
        });
      }
      const stuckCode = await new Promise<number | null>((resolve, reject) => {
        stuckChild.once('error', reject);
        stuckChild.once('close', (exitCode) => resolve(exitCode));
      });
      expect(stuckCode, stuckOutput).not.toBe(0);
      expect(stuckOutput).toMatch(
        /A stalled stand-in host started by \\?"leaves a helper whose stop never resolves\\?" did not end after it was stopped\./
      );
      expect(stuckOutput).toContain(
        'ok 2 - stuck-helper.test.ts > still stopped the Core of the earlier case'
      );

      const sharedFile = join(dir, 'shared-outside-host.test.ts');
      const sharedConfig = join(dir, 'shared-outside-host.config.mjs');
      await writeFile(
        sharedConfig,
        `export default {
  root: ${JSON.stringify(dir)},
  test: {
    include: ['shared-outside-host.test.ts'],
    globalSetup: [],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 1,
  },
};\n`
      );
      await writeFile(
        sharedFile,
        `import { createServer, type Http2Server, type ServerHttp2Session } from 'node:http2';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { OutsideHost } from ${JSON.stringify(OUTSIDE_HOST_URL)};

const sessions: ServerHttp2Session[] = [];
let server: Http2Server;
let sharedHost: OutsideHost;
let generation = 0;
let exchanges = 0;

beforeAll(async () => {
  server = createServer();
  server.on('session', (session) => {
    session.on('error', () => {});
    sessions.push(session);
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const path = String(headers[':path'] ?? '');
    const chunks: Buffer[] = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => {
      if (stream.destroyed || stream.closed) return;
      if (path === '/api/nanohost/transport/session/admit') {
        generation += 1;
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ connectionGeneration: generation }));
        return;
      }
      if (path === '/api/nanohost/transport/session/readiness') {
        stream.respond({ ':status': 204 });
        stream.end();
        return;
      }
      if (path === '/api/nanohost/transport/objects/exchange') {
        exchanges += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { session: unknown };
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ schemaVersion: 1, session: body.session, revision: 1, objects: [] }));
        return;
      }
      stream.respond({ ':status': 404 });
      stream.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  sharedHost = new OutsideHost({ port, slots: ${JSON.stringify(slotsDir)} });
  await sharedHost.connect();
});

afterAll(async () => {
  await sharedHost?.disconnect();
  for (const session of sessions) session.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it('reconnects the shared OutsideHost inside one case', async () => {
  await sharedHost.disconnect();
  await sharedHost.connect();
  expect(sessions).toHaveLength(2);
  expect(sessions[1]?.closed).toBe(false);
});

it('keeps the shared OutsideHost connected and serving the next case', async () => {
  expect(sessions[1]?.closed).toBe(false);
  const before = exchanges;
  await expect.poll(() => exchanges, { timeout: 5_000 }).toBeGreaterThan(before);
});
`
      );

      const sharedChild = spawn(
        process.execPath,
        [VITEST_BIN, 'run', '--config', sharedConfig, '--reporter=tap-flat'],
        { cwd: APP_ROOT, env: nestedEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let sharedOutput = '';
      for (const stream of [sharedChild.stdout, sharedChild.stderr]) {
        stream.on('data', (chunk) => {
          sharedOutput += String(chunk);
        });
      }
      const sharedCode = await new Promise<number | null>((resolve, reject) => {
        sharedChild.once('error', reject);
        sharedChild.once('close', (exitCode) => resolve(exitCode));
      });
      expect(sharedCode, sharedOutput).toBe(0);
      expect(sharedOutput).toContain(
        'ok 2 - shared-outside-host.test.ts > keeps the shared OutsideHost connected and serving the next case'
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips configured Core ports and holds colliding reservations until a distinct port is found', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openkit-core-ports-'));
    try {
      expect(await configuredCorePorts(dir)).toEqual(new Set());
      const slot = (name: string) => ({
        secretPath: join(dir, `${name}.token`),
        companionPath: join(dir, `${name}.meta`),
      });
      await mergeBootConfig(dir, {
        server: { bind: { host: '127.0.0.1', port: 41234 } },
        nanohost: {
          bind: { host: '127.0.0.1', port: 41235 },
          credentialRef: 'nanohost-transport:stand-in',
          credentialSlots: { A: slot('A'), B: slot('B') },
          identityId: 'stand-in-host',
          rendezvousUrl: 'http://127.0.0.1:41236',
        },
      });
      const excluded = await configuredCorePorts(dir);
      expect(excluded).toEqual(new Set([41234, 41235, 41236]));

      const events: string[] = [];
      const sequence = [41235, 41234, 41237];
      let cursor = 0;
      const picked = await freePort(excluded, async () => {
        const port = sequence[cursor++]!;
        events.push(`open:${port}`);
        return {
          port,
          close: async () => {
            events.push(`close:${port}`);
          },
        };
      });
      expect(picked).toBe(41237);
      // Excluded ports stay held until the distinct port is reserved, then all reservations close.
      expect(events.slice(0, 3)).toEqual(['open:41235', 'open:41234', 'open:41237']);
      expect(events.slice(3)).toEqual(
        expect.arrayContaining(['close:41237', 'close:41235', 'close:41234'])
      );
      expect(events).toHaveLength(6);

      // Fail closed if every probe collides with the excluded set.
      await expect(
        freePort(new Set([41235]), async () => ({ port: 41235, close: async () => {} }))
      ).rejects.toThrow('outside the excluded set');

      // Real loopback probe also skips an excluded port.
      const realExcluded = await freePort();
      const realDistinct = await freePort(new Set([realExcluded]));
      expect(realDistinct).not.toBe(realExcluded);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('walkLiveTree and readLiveFile tolerate vanished entries (ENOENT) while failing on unreadable ones (EACCES) and missing roots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openkit-live-tree-'));
    const lockedDir = join(dir, 'locked-dir');
    const lockedFile = join(dir, 'locked.txt');
    try {
      const keptFile = join(dir, 'kept', 'note.txt');
      const staging = join(dir, '.staging');
      const vanishing = join(staging, 'backup-job');
      await mkdir(join(dir, 'kept'), { recursive: true });
      await writeFile(keptFile, 'present');
      await mkdir(vanishing, { recursive: true });
      await writeFile(join(vanishing, 'tmp.bin'), 'staging');

      // Deterministically delete the staging subfolder right after its parent is listed,
      // forcing a real OS ENOENT when descending into it.
      let sawVanishingEnoent = false;
      const entries = await walkLiveTree(dir, async (directory) => {
        try {
          const listed = await readdir(directory, { withFileTypes: true });
          if (directory === staging) {
            await rm(vanishing, { recursive: true, force: true });
          }
          return listed;
        } catch (error) {
          if (directory === vanishing && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            sawVanishingEnoent = true;
          }
          throw error;
        }
      });
      expect(sawVanishingEnoent).toBe(true);
      expect(entries.some((entry) => entry.kind === 'file' && entry.path === keptFile)).toBe(true);

      // Missing root still fails closed (ENOENT).
      await expect(walkLiveTree(join(dir, 'does-not-exist'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Vanished file returns null from readLiveFile; present file returns its bytes/text.
      expect(await readLiveFile(join(dir, 'vanished.txt'))).toBeNull();
      expect(await readLiveFile(keptFile, 'utf8')).toBe('present');

      // Unreadable directory and unreadable file still fail closed (EACCES, never swallowed).
      if (process.getuid?.() !== 0) {
        await mkdir(lockedDir);
        await writeFile(lockedFile, 'secret');
        await chmod(lockedDir, 0o000);
        await chmod(lockedFile, 0o000);
        await expect(walkLiveTree(dir)).rejects.toMatchObject({ code: 'EACCES' });
        await expect(readLiveFile(lockedFile)).rejects.toMatchObject({ code: 'EACCES' });
      }
    } finally {
      await chmod(lockedDir, 0o700).catch(() => undefined);
      await chmod(lockedFile, 0o600).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
