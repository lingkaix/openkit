import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { knowledgeWorkItemId } from '../history/core-run-turns.js';
import { historySearchOperations } from '../history/history-message-search.js';
import { appendThreadMessage, openThread } from '../history/thread-commands.js';
import { connectHistory, workspaceHistory } from '../history/work-history.js';
import { createTurn, endTurn } from '../history/work-history-writes.js';
import type { GivenPage, PageChange } from '../knowledge/knowledge-given.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createHistoryReader } from './history-tool.js';

/*
 * What the history reader may put into an answer for a shared conversation that exists from before:
 * only what everybody who reads that conversation may read. No public operation opens a shared
 * conversation with the Assistant any more, so these cases ask the reader itself.
 *
 * And what it says about the Knowledge behind the answers of another conversation (A-POL-59). Such an
 * answer needs a Worker, so these cases write its Turns themselves.
 */

const MEMBER = 'usr_00000000-0000-7000-8000-000000000001';

let fixture: WorkspaceFixture;

beforeEach(async () => {
  fixture = await createWorkspaceFixture([MEMBER]);
});
afterEach(() => fixture.close());

/** The history as this person reads and writes it, when Policy restricts these Threads. */
function historyOf(restrictedThreadIds: readonly string[] = []) {
  const caller: StorageCaller = {
    kind: 'user',
    userId: MEMBER,
    isDeploymentAdministrator: false,
    closed: { threadIds: [], restrictedThreadIds: [...restrictedThreadIds], workspaceIds: [] },
  };
  return workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);
}
const command = () => ({
  actor: { kind: 'user' as const, id: MEMBER },
  authentication: null,
  requestId: randomUUID(),
});

const addThread = async (visibility: 'workspace' | 'private'): Promise<string> =>
  (await openThread(historyOf(), { ...command(), userId: MEMBER, visibility, name: 'A Thread' }))
    .id;

/** Records one message of the person in this Thread. */
const say = async (threadId: string, text: string): Promise<string> =>
  (await appendThreadMessage(historyOf(), { ...command(), threadId, text })).itemId;

/** The pages that each Turn was given, what became of them, and what the reader recorded. */
const noKnowledge = () => ({
  pages: new Map<string, GivenPage[]>(),
  states: new Map<string, PageChange['state']>(),
  /** Turns whose record is lost. */
  lost: new Set<string>(),
  recorded: [] as string[],
});

/** Starts a Turn in this Thread. */
async function startTurn(threadId: string): Promise<string> {
  const { owner } = historyOf();
  const id = allocateEntityId('tu');
  const turn = {
    ...{ id, owner, threadId, triggerActor: { kind: 'user' as const, id: MEMBER } },
    ...{ error: null, configVersion: null, startedAt: null, completedAt: null, durationMs: null },
  };
  await createTurn(historyOf(), { turn, preview: 'Do it', start: true });
  return id;
}

/** Writes a Turn of a Worker that got these pages, with its answer and other Items. */
async function answered(
  threadId: string,
  given: ReturnType<typeof noKnowledge>,
  pageIds: readonly string[],
  text: string,
  other: (turnId: string) => readonly Record<string, unknown>[] = () => []
): Promise<string> {
  const { owner } = historyOf();
  const id = await startTurn(threadId);
  const at = new Date().toISOString();
  const item = (fields: Record<string, unknown>) =>
    ({
      ...{ id: allocateEntityId('it'), owner, threadId, turnId: id, status: 'completed' },
      ...{ createdAt: at, completedAt: at, ...fields },
    }) as Item;
  const items = [...other(id), { type: 'assistant-message', text }].map(item);
  await endTurn({ ...historyOf(), caller: CORE_CALLER }, id, { outcome: 'completed', items });
  given.pages.set(
    id,
    pageIds.map((pageId) => ({
      ...{ ownerKind: 'workspace', pageScopeId: 'notebook', id: pageId, revision: 'a' },
      ...{ contentDigest: pageId, sourceReferences: [] },
    }))
  );
  return (items.at(-1) as Item).id;
}

/**
 * The reader of a run in `conversation`. Policy opens the Threads of `restricted` to this person and
 * not to every member; it is read again on each call.
 */
function reader(
  conversation: string,
  restricted: readonly string[],
  given = noKnowledge(),
  turnId: string = allocateEntityId('tu')
) {
  const { tool, mayStillUse } = createHistoryReader({
    turnId,
    outputThreadId: conversation,
    readAs: (use) => use(historyOf(restricted)),
    openGiven: () => ({
      knowledgeOf: async (places) =>
        new Map(
          [...places].map(({ turnId }) => {
            const pages = given.pages.get(turnId) ?? [];
            const changes = pages.flatMap(({ id: pageId, ownerKind: notebook }) => {
              const state = given.states.get(pageId);
              return state ? [{ notebook, pageId, state }] : [];
            });
            return [turnId, { pages, changes, isChecked: !given.lost.has(turnId) }];
          })
        ),
    }),
    recordGiven: async (_query, pages) => void given.recorded.push(...pages.map(({ id }) => id)),
  });
  const read = async (value: object) => {
    const result = await tool.execute(value, {
      signal: new AbortController().signal,
      toolOccurrence: 1,
    } as Parameters<typeof tool.execute>[1]);
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    return JSON.parse(text);
  };
  return { read, mayStillUse: () => mayStillUse(new AbortController().signal) };
}

it('shows a shared conversation nothing of a Thread that its Policy opens to some members only', async () => {
  const conversation = await addThread('workspace');
  const restricted = await addThread('workspace');
  const ordinary = await addThread('workspace');
  const secret = await say(restricted, 'The blue door code is QUARTZ-VAULT-4711.');
  const open = await say(ordinary, 'The blue door is painted.');
  const { read } = reader(conversation, [restricted]);

  const found = await read({ query: 'blue door' });
  expect(found.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([open]);
  expect(JSON.stringify(found)).not.toContain('QUARTZ-VAULT-4711');

  const range = (threadId: string, itemId: string) => ({
    range: { threadId, firstItemId: itemId, lastItemId: itemId },
  });
  expect(await read(range(restricted, secret))).toMatchObject({ code: 'history_unavailable' });
  expect((await read(range(ordinary, open))).items).toMatchObject([{ itemId: open }]);
});

it('keeps a page of found messages within its bound, and the rest of a message readable', async () => {
  const conversation = await addThread('workspace');
  const ordinary = await addThread('workspace');
  const long = `blue door ${'x'.repeat(8000)}`;
  const ids: string[] = [];
  for (let count = 0; count < 20; count++) ids.push(await say(ordinary, long));
  const { read } = reader(conversation, []);
  const found = await read({ query: 'blue door', limit: 20 });
  expect(found.items).toHaveLength(20);
  // The text counts in its JSON form, without the quotes and commas around it.
  const bytes = found.items.map(
    ({ text }: { text: string }) => Buffer.byteLength(JSON.stringify(text)) - 2
  );
  expect(bytes.reduce((sum: number, size: number) => sum + size, 0)).toBeLessThanOrEqual(32 * 1024);
  expect(found.items[0]).toMatchObject({ truncated: true });
  const first = ids[0] as string;
  const whole = await read({
    range: { threadId: ordinary, firstItemId: first, lastItemId: first },
  });
  expect(whole.items.map(({ text }: { text: string }) => text).join('')).toBe(long);
});

it('shows a private conversation a Thread that its person may read and other members may not', async () => {
  const conversation = await addThread('private');
  const restricted = await addThread('workspace');
  const secret = await say(restricted, 'The blue door code is 4711.');
  const { read } = reader(conversation, [restricted]);
  const found = await read({ query: 'blue door' });
  expect(found.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([secret]);
});

it('no longer allows an answer after a Thread that it read was closed to the readers', async () => {
  const conversation = await addThread('workspace');
  const ordinary = await addThread('workspace');
  const restricted: string[] = [];
  await say(ordinary, 'The blue door is painted.');
  const { read, mayStillUse } = reader(conversation, restricted);
  // What the run did not read cannot stop its answer.
  restricted.push(ordinary);
  expect(await mayStillUse()).toBe(true);
  restricted.pop();
  expect((await read({ query: 'blue door' })).items).toHaveLength(1);
  expect(await mayStillUse()).toBe(true);
  restricted.push(ordinary);
  expect(await mayStillUse()).toBe(false);
});

describe('A-POL-59: the Knowledge behind an answer of another conversation', () => {
  const found = async (given: ReturnType<typeof noKnowledge>) => {
    const conversation = await addThread('private');
    const turnId = await startTurn(conversation);
    const { read } = reader(conversation, [], given, turnId);
    const { items } = await read({ query: 'blue door', limit: 20 });
    return { items, read };
  };

  it('is recorded on the running Turn once', async () => {
    const given = noKnowledge();
    const other = await addThread('workspace');
    await answered(other, given, ['lantern'], 'The blue door is open.');
    const { items, read } = await found(given);
    expect(items).toEqual([expect.not.objectContaining({ knowledge: expect.anything() })]);
    expect(given.recorded).toEqual(['lantern']);
    await read({ query: 'blue door' });
    expect(given.recorded).toEqual(['lantern']);
  });

  it('is told beside the answer and each later one that can repeat it', async () => {
    const given = noKnowledge();
    const other = await addThread('workspace');
    const first = await answered(other, given, [], 'The blue door has a lock.');
    await answered(other, given, ['lantern'], 'The blue door is open.');
    await answered(other, given, ['shelf'], 'The blue door is open again.');
    await answered(other, given, [], 'As I said, the blue door is open.');
    const last = await say(other, 'Who opened the blue door?');
    given.states.set('lantern', 'changed').set('shelf', 'withdrawn');
    given.lost.add([...given.pages.keys()][3] as string);
    const { items, read } = await found(given);
    const lantern = { notebook: 'workspace', pageId: 'lantern', state: 'changed' };
    const shelf = { notebook: 'workspace', pageId: 'shelf', state: 'withdrawn' };
    const told = [
      ['The blue door has a lock.', undefined],
      ['The blue door is open.', { pages: [lantern] }],
      ['The blue door is open again.', { pages: [lantern, shelf] }],
      [
        'As I said, the blue door is open.',
        { pages: [lantern, shelf], sourcesCannotBeChecked: true },
      ],
      ['Who opened the blue door?', undefined],
    ];
    const known = ({ text, knowledge }: Record<string, unknown>) => [text, knowledge];
    expect(items.map(known)).toEqual([...told].reverse());
    const range = { threadId: other, firstItemId: first, lastItemId: last };
    expect((await read({ range, limit: 20 })).items.map(known)).toEqual(told);
  });

  it('is on the Turn that asked, so the Turn of the Knowledge Manager cannot be checked', async () => {
    const given = noKnowledge();
    const other = await addThread('workspace');
    const status = { type: 'status', level: 'info', title: 'Told', summary: 'Told.' };
    await answered(other, given, [], 'The blue door is open.', (turnId) => [
      { ...status, id: knowledgeWorkItemId(turnId) },
    ]);
    expect((await found(given)).items).toMatchObject([
      { knowledge: { sourcesCannotBeChecked: true } },
    ]);
  });
});

it('keeps shared history search hits and continuation invariant to private, restricted, and file-backed messages hidden from the conversation', async () => {
  const sharedConversation = await addThread('workspace');
  const sharedHistory = await addThread('workspace');
  const privateThread = await addThread('private');
  const restrictedThread = await addThread('workspace');

  const olderMatch = await say(sharedHistory, 'Shared harbor lantern schedule alpha.');
  const newerMatch = await say(sharedHistory, 'Shared harbor lantern schedule beta.');

  // Capture exact baseline before adding any private or restricted messages.
  const baselineAll = await reader(sharedConversation, [restrictedThread]).read({
    query: 'harbor lantern',
    limit: 20,
  });
  expect(baselineAll.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([
    newerMatch,
    olderMatch,
  ]);
  expect(baselineAll.next).toBeNull();
  expect(baselineAll.stoppedAtBound).toBeUndefined();

  const baselinePage1 = await reader(sharedConversation, [restrictedThread]).read({
    query: 'harbor lantern',
    limit: 1,
  });
  expect(baselinePage1.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([newerMatch]);
  expect(baselinePage1.next).toEqual(expect.any(String));
  expect(baselinePage1.stoppedAtBound).toBeUndefined();

  const baselinePage2 = await reader(sharedConversation, [restrictedThread]).read({
    query: 'harbor lantern',
    limit: 1,
    cursor: baselinePage1.next,
  });
  expect(baselinePage2.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([olderMatch]);
  expect(baselinePage2.next).toBeNull();
  expect(baselinePage2.stoppedAtBound).toBeUndefined();

  // Add >4,096 newer private inline messages, >9 MiB of file-backed private messages (above the
  // 8 MiB visible byte budget), restricted inline and file-backed messages, and interleaved blocks
  // that cross the raw-row per-read cap among hidden rows.
  const { owner } = historyOf();
  const appendBulkMessages = async (threadId: string, texts: readonly string[]): Promise<void> => {
    const chunkSize = 1000;
    for (let offset = 0; offset < texts.length; offset += chunkSize) {
      const slice = texts.slice(offset, offset + chunkSize);
      const turnId = await startTurn(threadId);
      const at = new Date().toISOString();
      const items: Item[] = slice.map(
        (text) =>
          ({
            id: allocateEntityId('it'),
            owner,
            threadId,
            turnId,
            status: 'completed',
            type: 'user-message',
            actor: { kind: 'user', id: MEMBER },
            text,
            createdAt: at,
            completedAt: at,
          }) as Item
      );
      await endTurn({ ...historyOf(), caller: CORE_CALLER }, turnId, {
        outcome: 'completed',
        items,
      });
    }
  };

  // Interleave 9 blocks of (1 visible non-matching shared message + 470 private messages = 4,230
  // private messages > 4,096 and > 2 x MAX_RAW_ROWS_PER_CALL) so a raw batch ending among hidden
  // rows would exhaust SEARCH_PAGES if it charged a full visible page.
  for (let block = 0; block < 9; block += 1) {
    await say(sharedHistory, `Shared unrelated note block ${block}.`);
    await appendBulkMessages(
      privateThread,
      Array.from({ length: 470 }, (_, i) => `Private filler block ${block} message ${i}.`)
    );
  }

  // Add >8.5 MiB of file-backed (>64 KiB each) private and restricted messages (exceeding the
  // 8 MiB visible byte budget), including matches.
  const largePadding = 'filler '.repeat(300_000); // ~2.1 MiB -> spills to content file
  const matchPadding = 'filler '.repeat(12_000); // ~84 KiB -> spills to content file
  const privateFileMatchText = `Private file harbor lantern secret ${matchPadding}`;
  const restrictedFileMatchText = `Restricted file harbor lantern secret ${matchPadding}`;
  await appendBulkMessages(privateThread, [
    ...Array.from({ length: 4 }, (_, i) => `Private large filler ${i} ${largePadding}`),
    privateFileMatchText,
  ]);
  const privateInlineMatch = await say(privateThread, 'Private inline harbor lantern secret.');
  await appendBulkMessages(restrictedThread, [
    `Restricted large filler ${matchPadding}`,
    restrictedFileMatchText,
  ]);
  const restrictedInlineMatch = await say(
    restrictedThread,
    'Restricted inline harbor lantern secret.'
  );

  // Shared conversation MUST get identical hits, identical null/non-null continuation, and no stop sign.
  const sharedAfterAll = await reader(sharedConversation, [restrictedThread]).read({
    query: 'harbor lantern',
    limit: 20,
  });
  expect(sharedAfterAll.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual(
    baselineAll.items.map(({ itemId }: { itemId: string }) => itemId)
  );
  expect(sharedAfterAll.next).toBeNull();
  expect(sharedAfterAll.stoppedAtBound).toBeUndefined();

  const sharedAfterPage1 = await reader(sharedConversation, [restrictedThread]).read({
    query: 'harbor lantern',
    limit: 1,
  });
  expect(sharedAfterPage1.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([
    newerMatch,
  ]);
  expect(sharedAfterPage1.next).toEqual(expect.any(String));
  expect(sharedAfterPage1.stoppedAtBound).toBeUndefined();

  const sharedAfterPage2 = await reader(sharedConversation, [restrictedThread]).read({
    query: 'harbor lantern',
    limit: 1,
    cursor: sharedAfterPage1.next,
  });
  expect(sharedAfterPage2.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([
    olderMatch,
  ]);
  expect(sharedAfterPage2.next).toBeNull();
  expect(sharedAfterPage2.stoppedAtBound).toBeUndefined();

  // Control: a private conversation of the same person finds the private and restricted inline and
  // file-backed matches.
  const privateConversation = await addThread('private');
  const privateTurnId = await startTurn(privateConversation);
  const privateResult = await reader(
    privateConversation,
    [restrictedThread],
    noKnowledge(),
    privateTurnId
  ).read({
    query: 'harbor lantern',
    limit: 20,
  });
  expect(privateResult.items, JSON.stringify(privateResult)).toBeDefined();
  const privateFoundIds = privateResult.items.map(({ itemId }: { itemId: string }) => itemId);
  const privateFoundTexts = privateResult.items.map(({ text }: { text: string }) => text);
  expect(privateFoundIds).toContain(privateInlineMatch);
  expect(privateFoundIds).toContain(restrictedInlineMatch);
  expect(
    privateFoundTexts.some((text: string) => text.includes('Private file harbor lantern'))
  ).toBe(true);
  expect(
    privateFoundTexts.some((text: string) => text.includes('Restricted file harbor lantern'))
  ).toBe(true);
}, 60_000);

async function appendBulkMessagesIn(
  hist: ReturnType<typeof workspaceHistory>,
  threadId: string,
  texts: readonly string[]
): Promise<void> {
  for (let offset = 0; offset < texts.length; offset += 1000) {
    const turnId = allocateEntityId('tu');
    await createTurn(hist, {
      turn: {
        id: turnId,
        owner: hist.owner,
        threadId,
        triggerActor: { kind: 'user', id: MEMBER },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'batch',
      start: true,
    });
    const at = new Date().toISOString();
    const items: Item[] = texts.slice(offset, offset + 1000).map(
      (text) =>
        ({
          id: allocateEntityId('it'),
          owner: hist.owner,
          threadId,
          turnId,
          status: 'completed',
          type: 'user-message',
          actor: { kind: 'user', id: MEMBER },
          text,
          createdAt: at,
          completedAt: at,
        }) as Item
    );
    await endTurn({ ...hist, caller: CORE_CALLER }, turnId, {
      outcome: 'completed',
      items,
    });
  }
}

it('keeps Tool continuation and stoppedAtBound identical across hidden-row counts at the exact 8 MiB byte cap', async () => {
  // Measure inline row framing bytes once through the storage owner so 256 rows equal exactly 8 MiB.
  const probeBody = 'q'.repeat(31 * 1024);
  const probeThread = await addThread('workspace');
  await appendBulkMessagesIn(historyOf(), probeThread, [probeBody]);
  const { client, target, request } = await connectHistory(historyOf());
  const probePage = await client.read(target, historySearchOperations.ops.messages, {
    ...request,
    query: 'unmatched-needle',
    before: null,
    projection: 'tool',
  });
  const framingBytes = probePage.readableBytes - probeBody.length;
  const exactRowTextLen = 32 * 1024 - framingBytes;
  expect(exactRowTextLen).toBeGreaterThan(30 * 1024);
  const exactBody = 'q'.repeat(exactRowTextLen);
  const visibleRows = Array.from({ length: 256 }, () => exactBody);

  const runCase = async (hiddenCount: number) => {
    const local = await createWorkspaceFixture([MEMBER]);
    try {
      const caller: StorageCaller = {
        kind: 'user',
        userId: MEMBER,
        isDeploymentAdministrator: false,
        closed: { threadIds: [], restrictedThreadIds: [], workspaceIds: [] },
      };
      const hist = workspaceHistory(local.dataRoot, local.workspaceId, caller);
      const mkCmd = () => ({
        actor: { kind: 'user' as const, id: MEMBER },
        authentication: null,
        requestId: randomUUID(),
      });
      const sharedConv = (
        await openThread(hist, {
          ...mkCmd(),
          userId: MEMBER,
          visibility: 'workspace',
          name: 'Conv',
        })
      ).id;
      const sharedHist = (
        await openThread(hist, {
          ...mkCmd(),
          userId: MEMBER,
          visibility: 'workspace',
          name: 'Hist',
        })
      ).id;
      const priv = (
        await openThread(hist, { ...mkCmd(), userId: MEMBER, visibility: 'private', name: 'Priv' })
      ).id;

      if (hiddenCount > 0) {
        await appendBulkMessagesIn(
          hist,
          priv,
          Array.from({ length: hiddenCount }, (_, i) => `Older hidden private row ${i}.`)
        );
      }
      await appendBulkMessagesIn(hist, sharedHist, visibleRows);

      const turnId = allocateEntityId('tu');
      await createTurn(hist, {
        turn: {
          id: turnId,
          owner: hist.owner,
          threadId: sharedConv,
          triggerActor: { kind: 'user', id: MEMBER },
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'ask',
        start: true,
      });

      const { tool } = createHistoryReader({
        turnId,
        outputThreadId: sharedConv,
        readAs: (use) => use(hist),
        openGiven: () => ({ knowledgeOf: async () => new Map() }),
        recordGiven: async () => undefined,
      });
      const read = async (value: object) => {
        const res = await tool.execute(value, {
          signal: new AbortController().signal,
          toolOccurrence: 1,
        } as Parameters<typeof tool.execute>[1]);
        return JSON.parse(res.content[0]?.type === 'text' ? res.content[0].text : '{}');
      };

      const page1 = await read({ query: 'unmatched-needle', limit: 20 });
      const page2 =
        page1.next !== null
          ? await read({ query: 'unmatched-needle', limit: 20, cursor: page1.next })
          : null;
      return {
        page1Items: page1.items.length,
        page1HasNext: page1.next !== null,
        page1Stopped: page1.stoppedAtBound === true,
        page2Items: page2 ? page2.items.length : null,
        page2HasNext: page2 ? page2.next !== null : null,
        page2Stopped: page2 ? page2.stoppedAtBound === true : null,
      };
    } finally {
      await local.close();
    }
  };

  const n0 = await runCase(0);
  const nUnder = await runCase(2040);
  const nOver = await runCase(2050);

  expect(nUnder).toEqual(n0);
  expect(nOver).toEqual(n0);
  expect(n0).toEqual({
    page1Items: 0,
    page1HasNext: true,
    page1Stopped: true,
    page2Items: 0,
    page2HasNext: false,
    page2Stopped: false,
  });
}, 60_000);

it('keeps Tool continuation and stoppedAtBound identical across hidden-row counts for an oversized 9 MiB file and progresses past it', async () => {
  const oversizedBody = `Oversized shared payload ${'z'.repeat(9 * 1024 * 1024)}`;

  const runCase = async (hiddenCount: number) => {
    const local = await createWorkspaceFixture([MEMBER]);
    try {
      const caller: StorageCaller = {
        kind: 'user',
        userId: MEMBER,
        isDeploymentAdministrator: false,
        closed: { threadIds: [], restrictedThreadIds: [], workspaceIds: [] },
      };
      const hist = workspaceHistory(local.dataRoot, local.workspaceId, caller);
      const mkCmd = () => ({
        actor: { kind: 'user' as const, id: MEMBER },
        authentication: null,
        requestId: randomUUID(),
      });
      const sharedConv = (
        await openThread(hist, {
          ...mkCmd(),
          userId: MEMBER,
          visibility: 'workspace',
          name: 'Conv',
        })
      ).id;
      const sharedHist = (
        await openThread(hist, {
          ...mkCmd(),
          userId: MEMBER,
          visibility: 'workspace',
          name: 'Hist',
        })
      ).id;
      const priv = (
        await openThread(hist, { ...mkCmd(), userId: MEMBER, visibility: 'private', name: 'Priv' })
      ).id;

      // Oldest row: one shared match proving Page 2 progresses past the oversized 9 MiB file.
      const olderMatch = (
        await appendThreadMessage(hist, {
          ...mkCmd(),
          threadId: sharedHist,
          text: 'Shared lighthouse signal after oversized file.',
        })
      ).itemId;

      if (hiddenCount > 0) {
        await appendBulkMessagesIn(
          hist,
          priv,
          Array.from({ length: hiddenCount }, (_, i) => `Older hidden private row ${i}.`)
        );
      }

      // Newest row: one 9 MiB visible non-matching file (exceeds the 8 MiB search byte cap alone).
      await appendBulkMessagesIn(hist, sharedHist, [oversizedBody]);

      const turnId = allocateEntityId('tu');
      await createTurn(hist, {
        turn: {
          id: turnId,
          owner: hist.owner,
          threadId: sharedConv,
          triggerActor: { kind: 'user', id: MEMBER },
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'ask',
        start: true,
      });

      const { tool } = createHistoryReader({
        turnId,
        outputThreadId: sharedConv,
        readAs: (use) => use(hist),
        openGiven: () => ({ knowledgeOf: async () => new Map() }),
        recordGiven: async () => undefined,
      });
      const read = async (value: object) => {
        const res = await tool.execute(value, {
          signal: new AbortController().signal,
          toolOccurrence: 1,
        } as Parameters<typeof tool.execute>[1]);
        return JSON.parse(res.content[0]?.type === 'text' ? res.content[0].text : '{}');
      };

      const page1 = await read({ query: 'lighthouse signal', limit: 20 });
      const page2 =
        page1.next !== null
          ? await read({ query: 'lighthouse signal', limit: 20, cursor: page1.next })
          : null;
      return {
        page1Items: page1.items.length,
        page1HasNext: page1.next !== null,
        page1Stopped: page1.stoppedAtBound === true,
        page2Matched:
          page2 !== null && page2.items.length === 1 && page2.items[0]?.itemId === olderMatch,
        page2HasNext: page2 ? page2.next !== null : null,
        page2Stopped: page2 ? page2.stoppedAtBound === true : null,
      };
    } finally {
      await local.close();
    }
  };

  const n0 = await runCase(0);
  const nUnder = await runCase(2040);
  const nOver = await runCase(2050);

  expect(nUnder).toEqual(n0);
  expect(nOver).toEqual(n0);
  expect(n0).toEqual({
    page1Items: 0,
    page1HasNext: true,
    page1Stopped: true,
    page2Matched: true,
    page2HasNext: false,
    page2Stopped: false,
  });
}, 60_000);
