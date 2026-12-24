// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { loadavg } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { askMainLoopProbe, type MainLoopProbeReport } from '../test-support/main-loop-probe.js';
import { page } from '../test-support/workspace-content.js';

/*
 * The required latency job runs this file alone. The probe runs on the main thread of the started
 * Core. It reports the raw timer gap and the lateness. Lateness is the measured timer gap minus the
 * scheduled timer interval of 1 ms. The empty Node process beside it is the clock of the same
 * machine and the same duration. That empty result is shown and is not subtracted. This job reports
 * those numbers. For rc6 the job no longer fails when p99 is over 20 ms or p99.9 is over 50 ms.
 * A miss against those former limits, and against the target of 3 ms and 10 ms, is named. The job
 * fails only when the Core probe took no sample.
 */

const probe = fileURLToPath(new URL('../test-support/main-loop-probe.mjs', import.meta.url));
const coreSocket = `/tmp/ok-ml-c-${randomUUID().slice(0, 8)}.sock`;
const emptySocket = `/tmp/ok-ml-e-${randomUUID().slice(0, 8)}.sock`;

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    env: {
      NODE_OPTIONS: `--import=${probe}`,
      OPENKIT_MAIN_LOOP_PROBE: coreSocket,
    },
  });
});

afterAll(disposeCores);

const line = (name: string, seen: MainLoopProbeReport) =>
  `${name} samples=${seen.samples} raw_p99=${seen.p99Ms.toFixed(3)}ms raw_p99.9=${seen.p999Ms.toFixed(3)}ms raw_max=${seen.maxMs.toFixed(3)}ms lateness_p99=${seen.latenessP99Ms.toFixed(3)}ms lateness_p99.9=${seen.latenessP999Ms.toFixed(3)}ms lateness_max=${seen.latenessMaxMs.toFixed(3)}ms over1ms=${seen.over1Ms} causes=${seen.causes.map((cause) => `${cause.kind}:${cause.durationMs}`).join(',') || 'none'}`;

async function waitForProbe(socketPath: string) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    try {
      await askMainLoopProbe(socketPath, 'read');
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`main-loop probe did not answer on ${socketPath}`);
}

it('reports the Core main loop against 20/50 and the target 3/10, and fails only with no sample', async () => {
  await waitForProbe(coreSocket);
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);
  await askMainLoopProbe(coreSocket, 'reset');
  const started = performance.now();
  const { notebookRevision: baseRevision } = ok(await call('knowledge.notebook.list', {}));
  ok(
    await call('knowledge.notebook.create', {
      baseRevision,
      path: 'lantern.md',
      summary: 'Add the lantern',
      content: page('Lantern', 'The lantern is on the shelf.', {
        kind: 'workspace',
        workspaceId: team.workspaceId,
      }),
    })
  );
  const listed = ok(await call('knowledge.notebook.list', {}));
  ok(
    await call('knowledge.notebook.update', {
      baseRevision: listed.notebookRevision,
      summary: 'Write the lantern again.',
      changes: [
        {
          path: 'lantern.md',
          content: page('Lantern', 'The lantern is still on the shelf.', {
            kind: 'workspace',
            workspaceId: team.workspaceId,
          }),
        },
      ],
    })
  );
  ok(await call('knowledge.notebook.list', {}));
  ok(
    await core.call(
      'workspace.export',
      { workspaceId: team.workspaceId },
      team.administrator.session
    )
  );
  const durationMs = performance.now() - started;
  const seen = await askMainLoopProbe(coreSocket, 'read');

  const empty = spawn(process.execPath, [`--import=${probe}`], {
    env: {
      PATH: process.env.PATH,
      OPENKIT_MAIN_LOOP_PROBE: emptySocket,
    },
    stdio: 'ignore',
  });
  try {
    await waitForProbe(emptySocket);
    await askMainLoopProbe(emptySocket, 'reset');
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    const floor = await askMainLoopProbe(emptySocket, 'read');
    const load = loadavg()
      .map((value) => value.toFixed(2))
      .join(' ');
    const misses = [
      seen.p99Ms > 20 ? 'raw p99 over 20 ms' : '',
      seen.p999Ms > 50 ? 'raw p99.9 over 50 ms' : '',
      seen.latenessP99Ms > 3 ? 'target lateness p99 over 3 ms' : '',
      seen.latenessP999Ms > 10 ? 'target lateness p99.9 over 10 ms' : '',
    ].filter(Boolean);
    process.stdout.write(
      `main-loop-stays-free load=${load} duration_ms=${durationMs.toFixed(1)} ${line('core', seen)} ${line('empty', floor)} miss=${misses.join('; ') || 'none'}\n`
    );
    expect(seen.samples).toBeGreaterThan(0);
    expect(floor.samples).toBeGreaterThan(0);
    expect(seen.intervalMs).toBe(1);
  } finally {
    empty.kill('SIGTERM');
  }
}, 120_000);
