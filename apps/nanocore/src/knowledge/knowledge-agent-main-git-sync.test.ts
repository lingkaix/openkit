// openkit-test-platform: posix

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { operationToolName } from '@openkit/app-api-schemas';
import { expect, it, vi } from 'vitest';
import { memoryFixture } from '../test-support/knowledge-main-git-fixture.js';

/** Counts synchronous git child-process launches made on the Main thread, which serves the ask. */
const mainSyncGit = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { isMainThread } = await import('node:worker_threads');
  const isGit = (command: unknown) =>
    typeof command === 'string' && /^(?:\S*\/)?git(?:\s|$)/.test(command);
  const counted =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>): ReturnType<F> => {
      if (isMainThread && isGit(args[0])) mainSyncGit.count += 1;
      return fn(...args) as ReturnType<F>;
    };
  return {
    ...real,
    default: real,
    execFileSync: counted(real.execFileSync),
    execSync: counted(real.execSync),
    spawnSync: counted(real.spawnSync),
  };
});

/** Same Provider Tool request shape as knowledge-agent.test.ts `call`. */
function call(name: string, args: Record<string, unknown>, callId = `call-${name}`) {
  return {
    id: randomUUID(),
    object: 'response' as const,
    output: [
      {
        type: 'function_call' as const,
        call_id: callId,
        name: operationToolName(name),
        arguments: JSON.stringify(args),
      },
    ],
  };
}

it('control: the counter sees one synchronous git launch on Main inside the window', () => {
  mainSyncGit.count = 0;
  execFileSync('git', ['--version']);
  expect(mainSyncGit.count).toBe(1);
});

it('launches no synchronous git process on Main during a current-self Memory ask', async () => {
  const f = await memoryFixture();
  let step = 0;
  f.createResponses.mockImplementation(async (_provider, _request, context) => {
    await context?.onUsage?.({ input_tokens: 9, output_tokens: 3, total_tokens: 12 });
    if (++step === 1) return call('knowledge.retrieval', { query: 'meridian violet tea' });
    if (step === 2) {
      const page = call('knowledge.page.read', { pageId: f.citation });
      const source = call('knowledge.source.read', { pageId: f.citation, sourceId: f.source.id });
      return { ...page, output: [...page.output, ...source.output] };
    }
    return call(
      'knowledge.result',
      { answer: 'You prefer violet tea.', citationIds: [f.citation], uncertainty: null },
      randomUUID()
    );
  });

  mainSyncGit.count = 0;
  const answer = await f.askMemory();
  const count = mainSyncGit.count;

  expect(answer).toMatchObject({
    answer: 'You prefer violet tea.',
    citations: [
      {
        reference: `${f.citation}@${f.memoryPageDigest}`,
        sourceReferences: [`source:${f.source.id}@${f.source.contentDigest}`],
      },
    ],
  });
  expect(count, 'synchronous git launches on Main during askKnowledgeAgent').toBe(0);
}, 60_000);
