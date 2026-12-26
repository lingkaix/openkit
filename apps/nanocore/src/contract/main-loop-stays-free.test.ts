// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { loadavg } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { askMainLoopProbe, type MainLoopProbeReport } from '../test-support/main-loop-probe.js';
import {
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * The required latency job runs this file alone. The probe runs on the main thread of the started
 * Core. It reports the raw timer gap and the lateness. Lateness is the measured timer gap minus the
 * scheduled timer interval of 1 ms. The empty Node process beside it is the clock of the same
 * machine and the same duration. That empty result is shown and is not subtracted. The NanoCore
 * main-loop budget is lateness p99 <= 5 ms and p99.9 <= 10 ms. A miss against that budget is named
 * in plain words and is recorded as a finding that gets a repair row. The job fails only when the
 * Core probe took no sample.
 */

const probe = fileURLToPath(new URL('../test-support/main-loop-probe.mjs', import.meta.url));
const coreSocket = `/tmp/ok-ml-c-${randomUUID().slice(0, 8)}.sock`;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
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

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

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

it('reports the Core main loop against the 5/10 ms lateness budget, and fails only with no sample', async () => {
  // The latency job expects one test. Print every measurement before checking its samples.
  const reports = [await measure('notebook', editAndExport), await measureConversation()];
  for (const { loadName, seen, floor } of reports) {
    expect(seen.samples, loadName).toBeGreaterThan(0);
    expect(floor.samples, loadName).toBeGreaterThan(0);
    expect(seen.intervalMs, loadName).toBe(1);
  }
}, 120_000);

async function editAndExport() {
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session);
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
}

async function measureConversation() {
  const { workspaceId, owner } = team;
  const threadId = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Project notes', visibility: 'private' },
      owner.session
    )
  ).id;
  // A person and the Assistant exchange about 10 kB each per Turn. Keep the whole growing history in the model request.
  const notes =
    'The production rollout of the new dashboard is ready for review and a second verification. '.repeat(
      110
    );
  provider.answer = () => ({ text: `Review ${provider.requests.length} ${notes}` });
  const ask = async (turn: number) => {
    ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId,
          threadId,
          targetRef: 'internal-role:assistant',
          input: `Log ${turn} ${notes}`,
        },
        owner.session
      )
    );
  };
  for (let i = 0; i < 6; i++) await ask(i);
  return measure('conversation', async () => {
    for (let i = 6; i < 13; i++) await ask(i);
  });
}

async function measure(loadName: string, work: () => Promise<void>) {
  await waitForProbe(coreSocket);
  const emptySocket = `/tmp/ok-ml-e-${randomUUID().slice(0, 8)}.sock`;
  const empty = spawn(process.execPath, [`--import=${probe}`], {
    env: {
      PATH: process.env.PATH,
      OPENKIT_MAIN_LOOP_PROBE: emptySocket,
    },
    stdio: 'ignore',
  });
  try {
    await waitForProbe(emptySocket);
    await Promise.all([
      askMainLoopProbe(coreSocket, 'reset'),
      askMainLoopProbe(emptySocket, 'reset'),
    ]);
    const started = performance.now();
    await work();
    const durationMs = performance.now() - started;
    const [seen, floor] = await Promise.all([
      askMainLoopProbe(coreSocket, 'read'),
      askMainLoopProbe(emptySocket, 'read'),
    ]);
    const load = loadavg()
      .map((value) => value.toFixed(2))
      .join(' ');
    const misses = [
      seen.latenessP99Ms > 5 ? 'lateness p99 over 5 ms budget' : '',
      seen.latenessP999Ms > 10 ? 'lateness p99.9 over 10 ms budget' : '',
    ].filter(Boolean);
    process.stdout.write(
      `main-loop-stays-free case=${loadName} load=${load} duration_ms=${durationMs.toFixed(1)} budget_lateness=5/10ms ${line('core', seen)} ${line('empty', floor)} miss=${misses.join('; ') || 'none'}\n`
    );
    return { loadName, seen, floor };
  } finally {
    empty.kill('SIGTERM');
  }
}
