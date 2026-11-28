// openkit-test-platform: posix

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { type PosixProcessIdentity, samePosixProcessPresent } from './_lib/process-observation.js';

const nanoCoreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const harnessModulePath = join(nanoCoreRoot, 'e2e', '_lib', 'harness.js');
const processObservationModulePath = join(nanoCoreRoot, 'e2e', '_lib', 'process-observation.js');
const vitestEntrypoint = join(nanoCoreRoot, 'node_modules', 'vitest', 'vitest.mjs');
const boundaries = ['success', 'test-failure', 'runner-cancellation'] as const;

type CleanupBoundary = (typeof boundaries)[number];

interface HarnessProcessRecord {
  core: PosixProcessIdentity;
  dataRoot: string;
  dataRootIdentity: { dev: number; ino: number };
  retrievalChildren: PosixProcessIdentity[];
}

interface BoundaryRecord extends HarnessProcessRecord {
  external?: HarnessProcessRecord & { markerPath: string };
}

test('cleans every positively identified fixture process at success, failure, and runner cancellation', async () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-nanocore-harness-cleanup-proof-'));
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  let cleanupErrors: string[] = [];

  try {
    expect(
      unrelated.pid,
      'The unrelated positive-PID control process did not start'
    ).toBeGreaterThan(0);
    const records = await runBoundaryFixture(fixtureRoot);
    expect(Object.keys(records).sort()).toEqual([...boundaries].sort());
    for (const boundary of boundaries) {
      const record = records[boundary];
      expect(record.core.pid, `${boundary} did not record a positive Core PID`).toBeGreaterThan(0);
      expect(
        record.retrievalChildren.length,
        `${boundary} must observe the fixture Retrieval Kernel child before cleanup`
      ).toBeGreaterThan(0);
      for (const child of record.retrievalChildren) {
        expect(
          child.pid,
          `${boundary} did not record a positive Retrieval Kernel PID`
        ).toBeGreaterThan(0);
      }
    }

    const ownedProcesses = boundaries.flatMap((boundary) => {
      const record = records[boundary];
      return [
        record.core,
        ...record.retrievalChildren,
        ...(record.external ? [record.external.core, ...record.external.retrievalChildren] : []),
      ];
    });
    await waitFor(
      () => ownedProcesses.every((identity) => !samePosixProcessPresent(identity)),
      25_000,
      'fixture-owned Core and Retrieval Kernel processes to be absent'
    );
    for (const boundary of boundaries) {
      const record = records[boundary];
      expect(
        existsSync(record.dataRoot),
        `${boundary} left its harness-owned data root behind`
      ).toBe(false);
      if (record.external) {
        expect(
          existsSync(record.external.markerPath),
          `${boundary} deleted a caller-owned marker during runner cancellation`
        ).toBe(true);
        expect(
          existsSync(record.external.dataRoot),
          `${boundary} deleted a caller-owned data root during runner cancellation`
        ).toBe(true);
      }
    }
    expect({
      exitCode: unrelated.exitCode,
      signalCode: unrelated.signalCode,
    }).toEqual({ exitCode: null, signalCode: null });
  } finally {
    if (unrelated.exitCode === null && unrelated.signalCode === null) {
      const exited = new Promise((resolveExit) => unrelated.once('exit', resolveExit));
      unrelated.kill('SIGKILL');
      await Promise.race([exited, sleep(2_000)]);
    }
    cleanupErrors = cleanupPublishedFixtureResidue(fixtureRoot);
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
  expect(cleanupErrors, 'Emergency proof cleanup failed').toEqual([]);
}, 180_000);

test.each(['running', 'restart'] as const)(
  'preserves a caller replacement of a harness-created directory during %s',
  async (boundary) => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-directory-ownership-proof-'));
    const specPath = join(fixtureRoot, 'replacement.spec.ts');
    const configPath = join(fixtureRoot, 'vitest.config.mjs');
    const recordPath = join(fixtureRoot, 'record.json');
    writeFileSync(
      specPath,
      `
      import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { it } from 'vitest';
      import { startNanoCoreHarness } from ${JSON.stringify(harnessModulePath)};
      import { readPosixProcess } from ${JSON.stringify(processObservationModulePath)};
      it('disconnect with a replaced root', async () => {
        let harness = await startNanoCoreHarness({ seedDemoWorkspace: false });
        const dataRoot = harness.dataRoot;
        if (${JSON.stringify(boundary)} === 'restart') await harness.stop();
        renameSync(dataRoot, join(${JSON.stringify(fixtureRoot)}, 'original'));
        mkdirSync(dataRoot);
        const markerPath = join(dataRoot, 'caller-marker');
        writeFileSync(markerPath, 'caller directory must survive');
        if (${JSON.stringify(boundary)} === 'restart') {
          harness = await startNanoCoreHarness({ dataRoot, seedDemoWorkspace: false });
        }
        writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
          core: readPosixProcess(harness.corePid), dataRoot, markerPath,
        }));
        await new Promise(() => {});
      });
    `
    );
    writeFileSync(
      configPath,
      `export default { test: { include: [${JSON.stringify(specPath)}], pool: 'forks', testTimeout: 60_000 } };`
    );
    const runner = spawn(
      process.execPath,
      [vitestEntrypoint, 'run', '--root', nanoCoreRoot, '--config', configPath],
      {
        cwd: nanoCoreRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let output = '';
    runner.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    runner.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const closed = new Promise((resolveClose) => runner.once('close', resolveClose));
    let record: { core: PosixProcessIdentity; dataRoot: string; markerPath: string } | undefined;
    try {
      await waitFor(
        () => existsSync(recordPath),
        45_000,
        `replacement fixture readiness: ${output}`
      );
      record = JSON.parse(readFileSync(recordPath, 'utf8')) as NonNullable<typeof record>;
      runner.kill('SIGINT');
      await Promise.race([
        closed,
        sleep(15_000).then(() => {
          throw new Error(`Runner did not exit: ${output}`);
        }),
      ]);
      await waitFor(
        () => !samePosixProcessPresent(record!.core),
        10_000,
        'replaced-root Core exit'
      );
      expect(existsSync(record.dataRoot), 'Caller replacement directory must remain').toBe(true);
      expect(readFileSync(record.markerPath, 'utf8')).toBe('caller directory must survive');
      expect(existsSync(join(fixtureRoot, 'original')), 'Moved original must not be followed').toBe(
        true
      );
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
      await closed;
      if (!record && existsSync(recordPath)) record = JSON.parse(readFileSync(recordPath, 'utf8'));
      if (record) {
        if (samePosixProcessPresent(record.core)) process.kill(record.core.pid, 'SIGKILL');
        rmSync(record.dataRoot, { recursive: true, force: true });
      }
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  },
  90_000
);

/**
 * Removes only exact leftover processes and roots published by the fixture's own records.
 *
 * PID reuse is fail-closed: a live process with a different start time or argument vector is
 * never signaled, and a root outside the harness-owned prefix or with a different filesystem identity is never removed.
 *
 * @param fixtureRoot Disposable proof directory owned by this test.
 * @returns Explicit cleanup failures for the test to report.
 */
function cleanupPublishedFixtureResidue(fixtureRoot: string): string[] {
  const errors: string[] = [];
  for (const boundary of boundaries) {
    const recordPath = join(fixtureRoot, `${boundary}.json`);
    if (!existsSync(recordPath)) continue;
    let record: BoundaryRecord;
    try {
      record = JSON.parse(readFileSync(recordPath, 'utf8')) as BoundaryRecord;
    } catch (error) {
      errors.push(
        `could not read the ${boundary} process record: ${error instanceof Error ? error.message : String(error)}`
      );
      continue;
    }
    for (const identity of [
      record.core,
      ...record.retrievalChildren,
      ...(record.external ? [record.external.core, ...record.external.retrievalChildren] : []),
    ]) {
      if (!samePosixProcessPresent(identity)) continue;
      try {
        process.kill(identity.pid, 'SIGKILL');
      } catch (error) {
        errors.push(
          `could not kill exact fixture PID ${identity.pid}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (basename(record.dataRoot).startsWith('openkit-nanocore-e2e-')) {
      try {
        const current = lstatSync(record.dataRoot, { throwIfNoEntry: false });
        if (
          current?.isDirectory() &&
          current.dev === record.dataRootIdentity.dev &&
          current.ino === record.dataRootIdentity.ino
        ) {
          rmSync(record.dataRoot, { force: true, recursive: true });
        }
      } catch (error) {
        errors.push(
          `could not remove fixture data root: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    } else if (existsSync(record.dataRoot)) {
      errors.push(`refused to remove a data root outside the harness-owned prefix: ${boundary}`);
    }
  }
  return errors;
}

/**
 * Runs one real Vitest fixture through success, failure, and cancellation boundaries.
 *
 * The first two boundaries complete through the ordinary `afterEach` harness cleanup path.
 * The last boundary remains in flight until this parent cancels the nested runner through SIGINT.
 *
 * @param fixtureRoot Disposable proof directory owned by this test.
 * @returns Exact process and data-root observations made before each cleanup boundary.
 */
async function runBoundaryFixture(
  fixtureRoot: string
): Promise<Record<CleanupBoundary, BoundaryRecord>> {
  const specPath = join(fixtureRoot, 'harness-cleanup-boundary.spec.ts');
  const configPath = join(fixtureRoot, 'vitest.config.mjs');
  writeFileSync(specPath, boundaryFixtureSource());
  writeFileSync(
    configPath,
    `export default { test: { include: [${JSON.stringify(specPath)}], pool: 'forks', testTimeout: 60_000, hookTimeout: 30_000 } };\n`
  );

  const runner = spawn(
    process.execPath,
    [vitestEntrypoint, 'run', '--root', nanoCoreRoot, '--config', configPath],
    {
      cwd: nanoCoreRoot,
      env: { ...process.env, OPENKIT_CLEANUP_RECORD_ROOT: fixtureRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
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
      () => existsSync(join(fixtureRoot, 'runner-cancellation.json')),
      90_000,
      `the nested runner to reach the in-flight cancellation boundary\n${output}`
    );
    runner.kill('SIGINT');
    const exit = await Promise.race([
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) =>
        runner.once('exit', (code, signal) => resolveExit({ code, signal }))
      ),
      sleep(15_000).then(() => null),
    ]);
    expect(exit, `nested Vitest runner did not exit after cancellation\n${output}`).not.toBeNull();
    await runnerClosed;

    const records: Partial<Record<CleanupBoundary, BoundaryRecord>> = {};
    for (const boundary of boundaries) {
      const path = join(fixtureRoot, `${boundary}.json`);
      expect(existsSync(path), `${boundary} did not publish its positive process record`).toBe(
        true
      );
      records[boundary] = JSON.parse(readFileSync(path, 'utf8')) as BoundaryRecord;
    }
    return records as Record<CleanupBoundary, BoundaryRecord>;
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
    await runnerClosed;
  }
}

/** Returns the temporary Vitest fixture source with repository paths bound exactly. */
function boundaryFixtureSource(): string {
  return `import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, it } from 'vitest';
import {
  removeDataRoot,
  startNanoCoreHarness,
} from ${JSON.stringify(harnessModulePath)};
import { findRetrievalKernelChildren, readPosixProcess } from ${JSON.stringify(processObservationModulePath)};

let harness;
let externalHarness;
afterEach(async () => {
  const current = harness;
  const external = externalHarness;
  harness = undefined;
  externalHarness = undefined;
  await Promise.all([current?.stop(), external?.stop()]);
  if (current) await removeDataRoot(current.dataRoot);
});

async function observeHarness(current) {
  const deadline = Date.now() + 5_000;
  let retrievalChildren = [];
  while (Date.now() < deadline) {
    retrievalChildren = findRetrievalKernelChildren(current.corePid, current.dataRoot);
    if (retrievalChildren.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const core = readPosixProcess(current.corePid);
  if (!core) throw new Error('Could not observe the positive NanoCore fixture process.');
  const identity = lstatSync(current.dataRoot);
  return {
    core,
    dataRoot: current.dataRoot,
    dataRootIdentity: { dev: identity.dev, ino: identity.ino },
    retrievalChildren,
  };
}

async function publishRecord(boundary) {
  const record = await observeHarness(harness);
  if (externalHarness) {
    record.external = {
      ...(await observeHarness(externalHarness)),
      markerPath: join(externalHarness.dataRoot, 'caller-marker'),
    };
  }
  writeFileSync(
    join(process.env.OPENKIT_CLEANUP_RECORD_ROOT, boundary + '.json'),
    JSON.stringify(record),
  );
}

it('success boundary cleanup', async () => {
  harness = await startNanoCoreHarness({ seedDemoWorkspace: false });
  await publishRecord('success');
});

it('test failure boundary cleanup', async () => {
  harness = await startNanoCoreHarness({ seedDemoWorkspace: false });
  await publishRecord('test-failure');
  throw new Error('intentional harness cleanup boundary failure');
});

it('runner cancellation boundary cleanup', async () => {
  harness = await startNanoCoreHarness({ seedDemoWorkspace: false });
  const restartDataRoot = harness.dataRoot;
  await harness.stop();
  harness = await startNanoCoreHarness({
    dataRoot: restartDataRoot,
    seedDemoWorkspace: false,
  });

  const callerDataRoot = join(process.env.OPENKIT_CLEANUP_RECORD_ROOT, 'caller-data-root');
  mkdirSync(callerDataRoot, { recursive: true });
  writeFileSync(join(callerDataRoot, 'caller-marker'), 'caller data must survive');
  externalHarness = await startNanoCoreHarness({
    dataRoot: callerDataRoot,
    seedDemoWorkspace: false,
  });

  await publishRecord('runner-cancellation');
  await new Promise(() => {});
});
`;
}

/** Waits for one observed state transition and fails with the named evidence when it does not occur. */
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

/** Resolves after a short polling interval. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
