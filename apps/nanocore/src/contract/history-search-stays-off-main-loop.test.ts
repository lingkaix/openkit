// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { askMainLoopProbe, formatMainLoopReport } from '../test-support/main-loop-probe.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

const probe = fileURLToPath(new URL('../test-support/main-loop-probe.mjs', import.meta.url));
const coreSocket = `/tmp/ok-ml-hs-c-${randomUUID().slice(0, 8)}.sock`;
const emptySocket = `/tmp/ok-ml-hs-e-${randomUUID().slice(0, 8)}.sock`;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

/** Observe every completed file page, including pages without hits, on the Worker that received it. */
function historyReplies(): string {
  const source = `
import { isMainThread, Worker } from 'node:worker_threads';
if (isMainThread) {
  const send = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (request, ...rest) {
    if (request?.kind === 'match-history-items' && request.query === '"pin"') {
      const { id, entries, projection } = request;
      const received = (reply) => {
        if (reply.id !== id) return;
        this.off('message', received);
        if (!reply.ok) return;
        const markers = [];
        for (const [index, entry] of entries.entries()) {
          if (!entry.content.reference.locator) continue;
          const hit = reply.value.matches.some(result =>
            result.index === index && result.kind === projection && result.match.id === entry.id
          );
          markers.push((hit ? 'history-file-hit ' : 'history-file-miss ') + projection + ' ' + entry.id);
        }
        process.stdout.write(markers.join('\\n') + '\\n');
      };
      this.on('message', received);
    }
    return send.call(this, request, ...rest);
  };
}
`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    env: {
      NODE_OPTIONS: `--import=${probe} --import=${historyReplies()}`,
      OPENKIT_MAIN_LOOP_PROBE: coreSocket,
    },
  });
  await configureModelProvider(core, team.administrator.session, provider);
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

it('matches file-backed history in the file worker for app.search and thread_history_read', async () => {
  await waitForProbe(coreSocket);
  const { workspaceId, owner, member } = team;

  // Seed one 31.5 MB file-backed assistant message (near the 32 MiB CONTENT_BODY_LIMITS.fileBytes cap)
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
  const heavyItemId = ok(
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
  ).item.id;

  // Also seed 60 spilled-to-file (64 KiB each, 3.75 MiB total) worst-case shared messages
  // for both app.search and thread_history_read.
  const matchThread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Release notes', visibility: 'workspace' },
      owner.session
    )
  );
  const sharedWorstCase = 'shipping spinning '.repeat(3_630);
  const sharedItemIds: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    const message = ok(
      await core.call(
        'thread.message-append',
        {
          workspaceId,
          threadId: matchThread.id,
          text: `Shared ${i}: ${sharedWorstCase}`.padEnd(65_536, 'x'),
        },
        owner.session
      )
    );
    sharedItemIds.push(message.itemId);
  }

  // Warm up both routes with a different query so no warm-up reply counts towards the proof.
  ok(await core.call('app.search', { query: '"hip"' }, member.session));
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
        toolCalls: [{ name: 'thread_history_read', arguments: { query: '"hip"', limit: 5 } }],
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

  // Only the measured calls can find this hit. At the message limit the stored Item,
  // including its metadata, exceeds the inline limit (A-STO-68).
  const matchedMsg = ok(
    await core.call(
      'thread.message-append',
      {
        workspaceId,
        threadId: matchThread.id,
        text: 'Please pin this release build now. '.padEnd(65_536, 'x'),
      },
      owner.session
    )
  );

  const waves = 3;
  const searchesPerWave = 4;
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

    // Run 3 waves of 4 concurrent worst-case app.search calls (each scanning 31.5 MB + 3.75 MiB)
    // alongside a live Assistant Turn running thread.history.read across the 3.75 MiB shared files
    // (~437 MB total scanned across 12 searches and 3 live Assistant Turns, >1,000 probe samples).
    for (let wave = 0; wave < waves; wave += 1) {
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
          Array.from({ length: searchesPerWave }, () =>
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
      `history-search-main-loop duration_ms=${durationMs.toFixed(1)} file_bytes=${worstCaseText.length} ${formatMainLoopReport(seen, floor)}\n`
    );
    expect(seen.samples).toBeGreaterThan(0);
    expect(floor.samples).toBeGreaterThan(0);
  } finally {
    empty.kill('SIGTERM');
  }

  // Wait for both output pipes to close before counting replies.
  await core.stop();
  const replies = core.output().split('\n');
  const count = (marker: string) => replies.filter((line) => line === marker).length;
  const searches = waves * searchesPerWave;
  expect(
    count(`history-file-hit excerpt ${matchedMsg.itemId}`),
    'app.search file worker hits'
  ).toBe(searches);
  expect(
    count(`history-file-hit tool ${matchedMsg.itemId}`),
    'thread_history_read file worker hits'
  ).toBe(waves);

  // A hit on the newest page proves nothing about older pages, including the 31.5 MB file.
  expect(count(`history-file-miss excerpt ${heavyItemId}`), 'app.search large file').toBe(searches);
  for (const id of sharedItemIds) {
    expect(count(`history-file-miss excerpt ${id}`), 'app.search shared file').toBe(searches);
    expect(count(`history-file-miss tool ${id}`), 'thread_history_read shared file').toBe(waves);
  }
}, 120_000);
