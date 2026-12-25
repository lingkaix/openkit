// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  endsWhenItsCaseEnds,
  fixtureRoot,
  startCore,
} from './core-process.js';

const APP_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CORE_PROCESS_URL = pathToFileURL(
  fileURLToPath(new URL('./core-process.ts', import.meta.url))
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
        helperStopped = true;
      }
    );
    expect(await isHealthy(sharedCore)).toBe(true);
    expect(await isHealthy(earlierCaseCore)).toBe(true);
  });

  it('ends the earlier case Core and helper before the next case while keeping the beforeAll Core alive', async () => {
    expect(await hasExited(earlierCaseCore)).toBe(true);
    expect(helperStopped).toBe(true);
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
});
