// openkit-test-platform: posix

import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { samePosixProcessPresent } from '../../../tests/support/posix-process-observation.mjs';
import { startIsolatedWebStack } from './_lib/servers.js';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playwrightEntrypoint = join(webRoot, 'node_modules', '@playwright', 'test', 'cli.js');

test.setTimeout(180_000);

interface PosixProcessIdentity {
  pid: number;
  ppid: number;
  startTime: string;
  argv: string[];
}

interface WebCancellationRecord {
  corePid: number;
  webPid: number;
  dataRoot: string;
  stackRootIdentity: { dev: number; ino: number };
  coreTree: PosixProcessIdentity[];
  webTree: PosixProcessIdentity[];
}

test('cleans the owned Web process trees after runner cancellation and restarts cleanly', async () => {
  // The nested runner must not clean artifacts owned by the outer runner.
  const outerArtifact = test.info().outputPath('outer-runner.txt');
  mkdirSync(dirname(outerArtifact), { recursive: true });
  writeFileSync(outerArtifact, 'outer runner artifact');
  const fixtureRoot = mkdtempSync(join(webRoot, '.web-cancel-proof-'));
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  let record: WebCancellationRecord | undefined;

  try {
    expect(unrelated.pid).toBeGreaterThan(0);
    record = await runWebCancellationFixture(fixtureRoot);
    expect(existsSync(outerArtifact), 'The nested runner must preserve outer artifacts').toBe(true);
    expect(record.corePid).toBeGreaterThan(0);
    expect(record.webPid).toBeGreaterThan(0);
    expect(record.coreTree.length).toBeGreaterThan(0);
    expect(record.coreTree.some((identity) => identity.pid === record.corePid)).toBe(true);
    expect(record.webTree.length).toBeGreaterThan(1);

    const ownedProcesses = [...record.coreTree, ...record.webTree];
    await waitFor(
      () => ownedProcesses.every((identity) => !samePosixProcessPresent(identity)),
      25_000,
      'fixture-owned Core, Web, and descendant processes to be absent'
    );
    expect({
      exitCode: unrelated.exitCode,
      signalCode: unrelated.signalCode,
    }).toEqual({ exitCode: null, signalCode: null });
    expect(existsSync(record.dataRoot)).toBe(false);

    const restarted = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
    try {
      const health = await fetch(`${restarted.coreUrl}/api/health`);
      expect(health.ok).toBe(true);
      expect(restarted.corePid).toBeGreaterThan(0);
      expect(restarted.webPid).toBeGreaterThan(0);
    } finally {
      await restarted.stop();
    }
  } finally {
    if (unrelated.exitCode === null && unrelated.signalCode === null) {
      const exited = new Promise((resolveExit) => unrelated.once('exit', resolveExit));
      unrelated.kill('SIGKILL');
      await Promise.race([exited, sleep(2_000)]);
    }
    record ??= readCancellationRecord(fixtureRoot);
    if (record) cleanupExactRecordedProcesses(record);
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
});

test('preserves a caller replacement of the Web stack cleanup root', async () => {
  const proofRoot = mkdtempSync(join(tmpdir(), 'openkit-web-root-ownership-'));
  const stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const stackRoot = dirname(stack.dataRoot);
  const movedRoot = join(proofRoot, 'original');
  const markerPath = join(stackRoot, 'caller-marker');
  try {
    renameSync(stackRoot, movedRoot);
    mkdirSync(stackRoot);
    writeFileSync(markerPath, 'caller directory must survive');
    await stack.stop();
    expect(readFileSync(markerPath, 'utf8')).toBe('caller directory must survive');
    expect(existsSync(movedRoot)).toBe(true);
  } finally {
    await stack.stop();
    rmSync(stackRoot, { recursive: true, force: true });
    rmSync(proofRoot, { recursive: true, force: true });
  }
});

async function runWebCancellationFixture(fixtureRoot: string): Promise<WebCancellationRecord> {
  const specPath = join(fixtureRoot, 'web-cancel-entry.spec.ts');
  const configPath = join(fixtureRoot, 'playwright.config.mjs');
  writeFileSync(specPath, webCancellationFixtureSource());
  // Playwright otherwise uses the enclosing package's test-results and removes outer traces.
  writeFileSync(
    configPath,
    `export default { testDir: ${JSON.stringify(fixtureRoot)}, outputDir: ${JSON.stringify(join(fixtureRoot, 'test-results'))}, testMatch: 'web-cancel-entry.spec.ts', workers: 1, timeout: 60_000, reporter: 'line' };\n`
  );

  const runner = spawn(process.execPath, [playwrightEntrypoint, 'test', '--config', configPath], {
    cwd: webRoot,
    env: { ...process.env, OPENKIT_WEB_CANCEL_RECORD_ROOT: fixtureRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  runner.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  runner.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  const runnerClosed = new Promise((resolve) => runner.once('close', resolve));

  try {
    await waitFor(
      () => existsSync(join(fixtureRoot, 'web-cancel-ready.json')),
      90_000,
      `the nested Web runner to reach the in-flight cancellation boundary\n${output}`
    );
    runner.kill('SIGINT');
    const exit = await Promise.race([
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) =>
        runner.once('exit', (code, signal) => resolveExit({ code, signal }))
      ),
      sleep(15_000).then(() => null),
    ]);
    expect(
      exit,
      `nested Playwright runner did not exit after cancellation\n${output}`
    ).not.toBeNull();
    expect(
      exit !== null && (exit.signal !== null || exit.code !== 0),
      `nested Playwright runner completed without cancellation\n${output}`
    ).toBe(true);
    await runnerClosed;
    const record = readCancellationRecord(fixtureRoot);
    expect(record, 'The canceled Web fixture did not publish its process record').toBeDefined();
    return record as WebCancellationRecord;
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
    await runnerClosed;
  }
}

function webCancellationFixtureSource(): string {
  return `import { lstatSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from '@playwright/test';
import { startIsolatedWebStack } from '../e2e/_lib/servers.js';
import { readPosixProcessTree } from '../../../tests/support/posix-process-observation.mjs';

let stack;
test.afterEach(async () => {
  const current = stack;
  stack = undefined;
  if (current) await current.stop();
});

test('runner cancellation boundary cleanup', async () => {
  stack = await startIsolatedWebStack({ mode: 'local', useSimulator: true });
  const identity = lstatSync(dirname(stack.dataRoot));
  writeFileSync(
    join(process.env.OPENKIT_WEB_CANCEL_RECORD_ROOT, 'web-cancel-ready.json'),
    JSON.stringify({
      corePid: stack.corePid,
      webPid: stack.webPid,
      dataRoot: stack.dataRoot,
      stackRootIdentity: { dev: identity.dev, ino: identity.ino },
      coreTree: readPosixProcessTree(stack.corePid),
      webTree: readPosixProcessTree(stack.webPid),
    }),
  );
  await new Promise(() => {});
});
`;
}

function readCancellationRecord(fixtureRoot: string): WebCancellationRecord | undefined {
  const recordPath = join(fixtureRoot, 'web-cancel-ready.json');
  if (!existsSync(recordPath)) return undefined;
  try {
    return JSON.parse(readFileSync(recordPath, 'utf8')) as WebCancellationRecord;
  } catch {
    return undefined;
  }
}

function cleanupExactRecordedProcesses(record: WebCancellationRecord): void {
  for (const identity of [...record.coreTree, ...record.webTree].reverse()) {
    if (!samePosixProcessPresent(identity)) continue;
    try {
      process.kill(identity.pid, 'SIGKILL');
    } catch {
      // The original assertion remains the failure; this is only fail-closed proof cleanup.
    }
  }
  const stackRoot = dirname(record.dataRoot);
  if (stackRoot.includes('openkit-web-e2e-')) {
    const current = lstatSync(stackRoot, { throwIfNoEntry: false });
    if (
      current?.isDirectory() &&
      current.dev === record.stackRootIdentity.dev &&
      current.ino === record.stackRootIdentity.ino
    ) {
      rmSync(stackRoot, { force: true, recursive: true });
    }
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  description: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
