import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { operationToolName } from '@openkit/app-api-schemas';
import { expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import * as manager from '../internal-agents/knowledge-manager-agent.js';
import { memoryFixture } from '../test-support/knowledge-main-git-fixture.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import type { KnowledgeAgentQuestion } from './knowledge-agent.js';
import {
  editMemoryPage,
  type MemoryWriter,
  readMemoryUser,
  saveMemoryPage,
} from './memory-lifecycle.js';
import { appendMemorySuppression } from './memory-maintenance.js';
import { KnowledgeNotebook } from './notebook.js';
import { resolveScopedNotebookOwner } from './scoped-notebook-owner.js';

/**
 * A current-self Memory ask keeps the revision it prepared. An unrelated Memory
 * publication that lands after the ask has started still lets the ask answer
 * from that one revision. Suppressing the cited page during the ask still fails it.
 */

const captured = vi.hoisted(() => ({
  question: undefined as KnowledgeAgentQuestion | undefined,
}));

vi.mock('./knowledge-agent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./knowledge-agent.js')>();
  return {
    ...actual,
    askKnowledgeAgent: (
      dependencies: Parameters<typeof actual.askKnowledgeAgent>[0],
      input: Parameters<typeof actual.askKnowledgeAgent>[1]
    ) => {
      captured.question = input;
      return actual.askKnowledgeAgent(dependencies, input);
    },
  };
});

/** Page the shared current-self fixture publishes before the ask. */
const PREFERENCE_PAGE = 'preferences';

type MemoryAsk = Awaited<ReturnType<typeof memoryFixture>>;
type ModelRequest = { input?: unknown };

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

function message(answer: string, citationIds: string[]) {
  return call('knowledge.result', { answer, citationIds, uncertainty: null }, randomUUID());
}

/** Reads the Provider-visible result of a real Tool. */
function toolOutput(request: ModelRequest, name: string, callId = `call-${name}`): string {
  const outputs = request.input as Array<{ type?: string; call_id?: string; output?: string }>;
  const result = outputs.find(
    (item) => item.type === 'function_call_output' && item.call_id === callId
  );
  expect(result?.output, `Missing actual ${name} result`).toBeTruthy();
  return result!.output!;
}

/** Writer for a public save or suppression, taken from the ask that is already running. */
async function currentSelfWriter(): Promise<MemoryWriter> {
  const access = captured.question?.access;
  if (!access?.coreDb || !access.userDb || !access.requestActor)
    throw new Error('The public ask entry did not carry current-self Memory access.');
  return {
    coreDb: access.coreDb,
    userDb: await readMemoryUser(access.coreDb.dataRoot, access.requestActor.userId),
    store: access.store,
    actor: access.requestActor,
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot: access.coreDb.dataRoot }),
    inflightCommands: new WeakMap(),
  };
}

function memoryNotebook(writer: MemoryWriter) {
  const owner = resolveScopedNotebookOwner({
    coreDb: writer.coreDb,
    actor: writer.actor,
    target: { kind: 'user' },
  });
  return {
    owner,
    notebook: new KnowledgeNotebook({
      repositoryPath: join(owner.notebookRoot, 'notebook.git'),
    }),
  };
}

/**
 * Public ask. The optional callback runs when the page read is already visible and
 * before the answer is submitted, the same point as a mid-ask suppression.
 */
async function driveMemoryAsk(f: MemoryAsk, duringAsk?: () => Promise<void>) {
  let step = 0;
  f.createResponses.mockImplementation(async (_provider, request: ModelRequest, context) => {
    await context?.onUsage?.({ input_tokens: 9, output_tokens: 3, total_tokens: 12 });
    if (++step === 1) return call('knowledge.retrieval', { query: 'meridian violet tea' });
    if (step === 2) {
      const page = call('knowledge.page.read', { pageId: f.citation });
      const source = call('knowledge.source.read', { pageId: f.citation, sourceId: f.source.id });
      return { ...page, output: [...page.output, ...source.output] };
    }
    expect(toolOutput(request, 'knowledge.page.read')).toContain('USER_PRIVATE_PAGE');
    if (duringAsk) await duringAsk();
    return message('You prefer violet tea.', [f.citation]);
  });
  return f.askMemory().then(
    (answer) => ({ answer, error: undefined as unknown }),
    (error: unknown) => ({ answer: undefined, error })
  );
}

function citedAnswer(f: MemoryAsk, revision: string) {
  return {
    answer: 'You prefer violet tea.',
    citations: [
      {
        reference: `${f.citation}@${f.memoryPageDigest}`,
        revision,
        sourceReferences: [`source:${f.source.id}@${f.source.contentDigest}`],
      },
    ],
  };
}

it('answers the same current-self Memory ask when nothing is published during it', async () => {
  captured.question = undefined;
  const f = await memoryFixture();
  let pinnedRevision = '';
  const outcome = await driveMemoryAsk(f, async () => {
    pinnedRevision = memoryNotebook(await currentSelfWriter()).notebook.publishedRevision();
  });
  expect(outcome.answer).toMatchObject(citedAnswer(f, pinnedRevision));
  expect(new Set(outcome.answer?.citations.map((citation) => citation.revision))).toEqual(
    new Set([pinnedRevision])
  );
}, 60_000);

it('answers a current-self Memory ask after an unrelated Memory page is published', async () => {
  captured.question = undefined;
  const f = await memoryFixture();
  let pinnedRevision = '';
  let publishedRevision = '';
  const outcome = await driveMemoryAsk(f, async () => {
    const writer = await currentSelfWriter();
    const { notebook } = memoryNotebook(writer);
    pinnedRevision = notebook.publishedRevision();
    const published = await saveMemoryPage(writer, {
      requestId: randomUUID(),
      baseRevision: pinnedRevision,
      pageId: 'unrelated-note',
      summary: 'Save an unrelated note during the ask',
      content: serializeKnowledgePageFixture(
        {
          title: 'Packing list',
          content: 'Bring a spare cable.',
          sourceReferences: [`source:${f.source.id}@${f.source.contentDigest}`],
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
        { kind: 'user', userId: writer.userDb.userId }
      ),
    });
    publishedRevision = published.notebookRevision;
  });
  expect(publishedRevision).not.toBe(pinnedRevision);
  expect(outcome.answer).toMatchObject(citedAnswer(f, pinnedRevision));
}, 60_000);

it('fails the ask when the asked Memory page is edited before answer submission', async () => {
  captured.question = undefined;
  const f = await memoryFixture();
  let pinnedRevision = '';
  let publishedRevision = '';
  const outcome = await driveMemoryAsk(f, async () => {
    const writer = await currentSelfWriter();
    const { notebook } = memoryNotebook(writer);
    pinnedRevision = notebook.publishedRevision();
    const original = notebook.readRevision(pinnedRevision).files[`${PREFERENCE_PAGE}.md`]!;
    const published = await editMemoryPage(writer, {
      requestId: randomUUID(),
      baseRevision: pinnedRevision,
      pageId: PREFERENCE_PAGE,
      summary: 'Edit the asked page during the ask',
      content: original.replace('meridian violet tea', 'ocean blue tea'),
    });
    publishedRevision = published.notebookRevision;
  });
  expect(publishedRevision).not.toBe(pinnedRevision);
  expect(outcome.answer).toBeUndefined();
  expect(outcome.error).toMatchObject({
    code: 'knowledge_query_failed',
    status: 422,
    details: { threadId: expect.any(String), turnId: expect.any(String) },
  });
}, 60_000);

it('fails the ask when the asked Memory page changes after the final snapshot', async () => {
  captured.question = undefined;
  const f = await memoryFixture();
  let pinnedRevision = '';
  let publishedRevision = '';
  // The manager has finished every async evidence preparation. Publish before the
  // ask resumes to validate and accept the returned answer.
  const run = manager.runKnowledgeManagerAgent;
  const spy = vi
    .spyOn(manager, 'runKnowledgeManagerAgent')
    .mockImplementationOnce(async (...args) => {
      const result = await run(...args);
      const writer = await currentSelfWriter();
      const { notebook } = memoryNotebook(writer);
      pinnedRevision = notebook.publishedRevision();
      const original = notebook.readRevision(pinnedRevision).files[`${PREFERENCE_PAGE}.md`]!;
      const published = await editMemoryPage(writer, {
        requestId: randomUUID(),
        baseRevision: pinnedRevision,
        pageId: PREFERENCE_PAGE,
        summary: 'Edit the asked page after the final snapshot',
        content: original.replace('meridian violet tea', 'ocean blue tea'),
      });
      publishedRevision = published.notebookRevision;
      return result;
    });
  const outcome = await driveMemoryAsk(f).finally(() => spy.mockRestore());
  expect(publishedRevision).not.toBe(pinnedRevision);
  expect(outcome.answer).toBeUndefined();
  expect(outcome.error).toMatchObject({
    code: 'knowledge_query_failed',
    status: 422,
    details: { threadId: expect.any(String), turnId: expect.any(String) },
  });
}, 60_000);

it('still fails the ask when the cited Memory page is suppressed after the ask has started', async () => {
  captured.question = undefined;
  const f = await memoryFixture();
  let step = 0;
  let readPage = '';
  f.createResponses.mockImplementation(async (_provider, request: ModelRequest) => {
    if (++step === 1) return call('knowledge.retrieval', { query: 'meridian violet tea' });
    if (step === 2) return call('knowledge.page.read', { pageId: f.citation });
    readPage = toolOutput(request, 'knowledge.page.read');
    const writer = await currentSelfWriter();
    const { owner, notebook } = memoryNotebook(writer);
    const revision = notebook.publishedRevision();
    const content = notebook.readRevision(revision).files[`${PREFERENCE_PAGE}.md`]!;
    appendMemorySuppression(owner.notebookRoot, {
      userId: writer.userDb.userId,
      actorId: writer.userDb.userId,
      requestId: randomUUID(),
      pageId: PREFERENCE_PAGE,
      lastRevision: revision,
      digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
      sourceFingerprints: [`source:${f.source.id}@${f.source.contentDigest}`],
    });
    return message('You prefer violet tea.', [f.citation]);
  });
  const outcome = await f.askMemory().then(
    (answer) => ({ answer, error: undefined as unknown }),
    (error: unknown) => ({ answer: undefined, error })
  );
  expect(outcome.answer).toBeUndefined();
  expect(outcome.error).toMatchObject({
    code: 'knowledge_query_failed',
    status: 422,
    details: { threadId: expect.any(String), turnId: expect.any(String) },
  });
  expect(readPage).toContain('USER_PRIVATE_PAGE');
}, 60_000);
