// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { loadavg } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  arrangeActionRules,
  arrangeConversationPolicy,
} from '../test-support/conversation-policy.js';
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
  core = await measuredCore();
});

function measuredCore() {
  return startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    env: {
      NODE_OPTIONS: `--import=${probe}`,
      OPENKIT_MAIN_LOOP_PROBE: coreSocket,
    },
  });
}

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const line = (name: string, seen: MainLoopProbeReport) =>
  `${name} samples=${seen.samples} raw_p99=${seen.p99Ms.toFixed(3)}ms raw_p99.9=${seen.p999Ms.toFixed(3)}ms raw_max=${seen.maxMs.toFixed(3)}ms lateness_p99=${seen.latenessP99Ms.toFixed(3)}ms lateness_p99.9=${seen.latenessP999Ms.toFixed(3)}ms lateness_max=${seen.latenessMaxMs.toFixed(3)}ms longest_hold_ms=${seen.longestHoldMs.toFixed(3)} over1ms=${seen.over1Ms} causes=${seen.causes.map((cause) => `${cause.kind}:${cause.durationMs}`).join(',') || 'none'}`;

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
  const notebook = await measure('notebook', editAndExport);
  const conversation = await measureConversation();
  const { reports, turns } = await measureTools();
  const pages = await measureNotebookImport();
  const policy = await measurePolicy();
  for (const { loadName, seen, floor } of [notebook, conversation, ...reports, pages, policy]) {
    expect(seen.samples, loadName).toBeGreaterThan(0);
    expect(floor.samples, loadName).toBeGreaterThan(0);
    expect(seen.intervalMs, loadName).toBe(1);
  }
  for (const { messages, calls, limit } of turns) {
    // Count actual history results. The provider adapter can also insert placeholder messages.
    const results = messages.filter(
      (message) => message.role === 'tool' && message.content.includes('Checkpoint ')
    );
    expect(results.length).toBe(calls);
    expect(new Set(results.map((result) => result.tool_call_id)).size).toBe(calls);
    for (const result of results) {
      const items: { text: string }[] = JSON.parse(result.content).items;
      expect(items.length).toBe(limit);
      expect(items.every((item) => item.text.startsWith('Checkpoint '))).toBe(true);
    }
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

async function newThread(
  name: string,
  visibility: 'private' | 'workspace' = 'private'
): Promise<string> {
  return ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name, visibility },
      team.owner.session
    )
  ).id;
}

async function ask(threadId: string, input: string) {
  ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId,
        targetRef: 'internal-role:assistant',
        input,
      },
      team.owner.session
    )
  );
}

const notes =
  'The production rollout of the new dashboard is ready for review and a second verification. ';

async function measureConversation() {
  const threadId = await newThread('Project notes');
  // A person and the Assistant exchange about 10 kB each per Turn.
  const text = notes.repeat(110);
  provider.answer = () => ({ text: `Review ${provider.requests.length} ${text}` });
  for (let i = 0; i < 6; i++) await ask(threadId, `Log ${i} ${text}`);
  return measure('conversation', async () => {
    for (let i = 6; i < 13; i++) await ask(threadId, `Log ${i} ${text}`);
  });
}

async function measureTools() {
  const threadId = await newThread('Release tasks', 'workspace');
  for (let i = 0; i < 20; i++) {
    ok(
      await core.call(
        'thread.message-append',
        {
          workspaceId: team.workspaceId,
          threadId,
          text: `Checkpoint ${i} ${notes.repeat(32)}`,
        },
        team.owner.session
      )
    );
  }
  const reports: Awaited<ReturnType<typeof measure>>[] = [];
  const turns: {
    calls: number;
    limit: number;
    messages: { role: string; content: string; tool_call_id: string }[];
  }[] = [];
  for (const [load, calls, limit] of [
    ['tools', 24, 1],
    ['results', 4, 20],
  ] as const) {
    reports.push(
      await measure(load, async () => {
        for (let i = 0; i < 4; i++) {
          const thread = await newThread('Review');
          const nextRequest = provider.requests.length + 1;
          let first = true;
          provider.answer = () => {
            if (!first) return { text: 'Noted.' };
            first = false;
            return {
              toolCalls: Array.from({ length: calls }, () => ({
                name: 'thread_history_read',
                arguments: { query: 'checkpoint', limit },
              })),
            };
          };
          await ask(thread, 'Review release tasks.');
          turns.push({
            calls,
            limit,
            messages: provider.requests[nextRequest]?.body.messages ?? [],
          });
        }
      })
    );
  }
  return { reports, turns };
}

/** A quarterly batch for twenty people. One long callback can be invisible at p99.9. */
async function measureNotebookImport() {
  const { workspaceId, owner } = team;
  const { notebookRevision: baseRevision } = ok(
    await core.call('knowledge.notebook.list', { workspaceId, limit: 1 }, owner.session)
  );
  const changes = Array.from({ length: 250 }, (_, index) => ({
    path: `report-${index}.md`,
    content: page(`Report ${index}`, notes.repeat(12), { kind: 'workspace', workspaceId }),
  }));
  return measure('import', async () => {
    ok(
      await core.call(
        'knowledge.notebook.update',
        { workspaceId, baseRevision, summary: 'Import quarterly reports', changes },
        owner.session
      )
    );
  });
}

async function measurePolicy() {
  const { dataRoot, administrator, owner, member, workspaceId } = team;
  await core.stop();
  await arrangeActionRules(
    dataRoot,
    administrator.userId,
    Array.from({ length: 200 }, (_, i) => ({
      workspaceId,
      userId: i % 2 ? owner.userId : member.userId,
      right: i % 4 < 2 ? 'action.discover' : 'action.execute',
      effect: 'prohibit',
    }))
  );
  core = await measuredCore();
  const list = async () => ok(await core.call('thread.list', { workspaceId }, owner.session));
  await list();
  return measure('policy', async () => {
    for (let i = 0; i < 100; i++) await list();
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
