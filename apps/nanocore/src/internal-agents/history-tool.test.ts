import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GivenPage, PageChange } from '../knowledge/knowledge-given.js';
import { knowledgeWorkItemId } from '../runtime/core-run-turns.js';
import { appendThreadMessage, openThread } from '../runtime/thread-commands.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createTurn, endTurn } from '../runtime/work-history-writes.js';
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
    expect(items.map(known)).toEqual(told);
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
