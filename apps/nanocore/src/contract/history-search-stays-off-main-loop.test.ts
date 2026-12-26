// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { askMainLoopProbe, type MainLoopProbeReport } from '../test-support/main-loop-probe.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';

const probe = fileURLToPath(new URL('../test-support/main-loop-probe.mjs', import.meta.url));
const coreSocket = `/tmp/ok-ml-hs-c-${randomUUID().slice(0, 8)}.sock`;
const emptySocket = `/tmp/ok-ml-hs-e-${randomUUID().slice(0, 8)}.sock`;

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

async function waitForProbe(socketPath: string): Promise<void> {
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

const summary = (name: string, seen: MainLoopProbeReport) =>
  `${name} samples=${seen.samples} lateness_p99=${seen.latenessP99Ms.toFixed(3)}ms lateness_p99.9=${seen.latenessP999Ms.toFixed(3)}ms lateness_max=${seen.latenessMaxMs.toFixed(3)}ms over1ms=${seen.over1Ms} causes=${seen.causes.map((cause) => `${cause.kind}:${cause.durationMs}`).join(',') || 'none'}`;

it('keeps Core main loop lateness within the 5/10 ms budget during worst-case 31.5 MiB file-backed history search', async () => {
  await waitForProbe(coreSocket);
  const { workspaceId, owner, member } = team;

  // Seed one 31.5 MiB file-backed assistant message (near the 32 MiB CONTENT_BODY_LIMITS.fileBytes cap)
  // filled with worst-case near-matches ("shipping spinning ") for quoted '"pin"'.
  const heavyThread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Heavy file log', visibility: 'private' },
      member.session
    )
  );
  const worstCaseText = 'shipping spinning '.repeat(1_750_000);
  provider.answer = () => ({ text: worstCaseText });
  ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId: heavyThread.id,
        targetRef: 'internal-role:assistant',
        input: 'Generate worst-case shipping log.',
      },
      member.session
    )
  );

  // Also seed 60 spilled-to-file (~65.5 KiB each, ~3.9 MiB total) worst-case shared messages
  // plus one genuine match so both app.search and thread.history.read scan multi-MiB files.
  const matchThread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Release notes', visibility: 'workspace' },
      owner.session
    )
  );
  const sharedWorstCase = 'shipping spinning '.repeat(3_630);
  for (let i = 0; i < 60; i += 1) {
    ok(
      await core.call(
        'thread.message-append',
        {
          workspaceId,
          threadId: matchThread.id,
          text: `Shared ${i}: ${sharedWorstCase}`,
        },
        owner.session
      )
    );
  }
  const matchedMsg = ok(
    await core.call(
      'thread.message-append',
      {
        workspaceId,
        threadId: matchThread.id,
        text: 'Please pin this release build now.',
      },
      owner.session
    )
  );

  // Warm up one search and one Assistant Turn with thread_history_read before resetting the probe
  // so one-time JIT settles.
  ok(await core.call('app.search', { query: '"pin"' }, member.session));
  const askThread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Owner talk', visibility: 'private' },
      owner.session
    )
  );
  let warmedTool = false;
  provider.answer = (request: ModelRequest) => {
    if (!warmedTool && lastToolResult(request) === undefined) {
      warmedTool = true;
      return {
        toolCalls: [{ name: 'thread_history_read', arguments: { query: '"pin"', limit: 5 } }],
      };
    }
    return { text: 'Warm.' };
  };
  ok(
    await core.call(
      'conversation.submit',
      {
        workspaceId,
        threadId: askThread.id,
        targetRef: 'internal-role:assistant',
        input: 'Warm up.',
      },
      owner.session
    )
  );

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

    // Run 3 waves of 4 concurrent worst-case app.search calls (each scanning 31.5 MiB + 3.9 MiB)
    // alongside a live Assistant Turn running thread.history.read across the 3.9 MiB shared files
    // (~436 MiB total scanned across 12 searches and 3 live Assistant Turns, >1,000 probe samples).
    for (let wave = 0; wave < 3; wave += 1) {
      const toolResults: unknown[] = [];
      provider.answer = (request: ModelRequest) => {
        const result = lastToolResult(request);
        if (result !== undefined) toolResults.push(result);
        if (toolResults.length === 0) {
          return {
            toolCalls: [{ name: 'thread_history_read', arguments: { query: '"pin"', limit: 20 } }],
          };
        }
        return { text: 'Checked.' };
      };

      const [searchReplies, turnReply] = await Promise.all([
        Promise.all(
          Array.from({ length: 4 }, () =>
            core.call('app.search', { query: '"pin"' }, member.session)
          )
        ),
        core.call(
          'conversation.submit',
          {
            workspaceId,
            threadId: askThread.id,
            targetRef: 'internal-role:assistant',
            input: `Check release notes (wave ${wave + 1}).`,
          },
          owner.session
        ),
      ]);

      for (const reply of searchReplies) {
        const found = ok(reply);
        expect(found.items.map(({ id }: { id: string }) => id)).toContain(matchedMsg.itemId);
        expect(found.items.filter(({ kind }: { kind: string }) => kind === 'item')).toHaveLength(1);
      }
      ok(turnReply);
      expect(
        (toolResults[0] as { items: { itemId: string }[] }).items.map((x) => x.itemId)
      ).toEqual([matchedMsg.itemId]);
    }

    const durationMs = performance.now() - started;
    const [seen, floor] = await Promise.all([
      askMainLoopProbe(coreSocket, 'read'),
      askMainLoopProbe(emptySocket, 'read'),
    ]);
    process.stdout.write(
      `history-search-main-loop duration_ms=${durationMs.toFixed(1)} file_bytes=${worstCaseText.length} ${summary('core', seen)} ${summary('empty', floor)}\n`
    );
    expect(seen.samples).toBeGreaterThan(0);
    expect(floor.samples).toBeGreaterThan(0);
    expect(seen.latenessP99Ms).toBeLessThanOrEqual(floor.latenessP99Ms + 5);
    expect(seen.latenessP999Ms).toBeLessThanOrEqual(floor.latenessP999Ms + 10);
  } finally {
    empty.kill('SIGTERM');
  }
}, 120_000);
