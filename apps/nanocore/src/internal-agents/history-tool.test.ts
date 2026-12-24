import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendThreadMessage, openThread } from '../runtime/thread-commands.js';
import { workspaceHistory } from '../runtime/work-history.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  createStorageFixture,
  type StorageFixture,
} from '../storage/test-support/storage-fixture.js';
import { createHistoryReader } from './history-tool.js';

/*
 * What the history reader may put into an answer for a shared conversation that exists from before:
 * only what everybody who reads that conversation may read. No public operation opens a shared
 * conversation with the Assistant any more, so these cases ask the reader itself.
 */

const MEMBER = 'usr_00000000-0000-7000-8000-000000000001';

let fixture: StorageFixture;

beforeEach(() => {
  fixture = createStorageFixture([MEMBER]);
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

/**
 * The reader of a run in `conversation`. Policy opens the Threads of `restricted` to this person and
 * not to every member; it is read again on each call.
 */
function reader(conversation: string, restricted: readonly string[]) {
  const { tool, mayStillUse } = createHistoryReader({
    turnId: allocateEntityId('tu'),
    outputThreadId: conversation,
    readAs: (use) => use(historyOf(restricted)),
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
  const secret = await say(restricted, 'The blue door code is 4711.');
  const open = await say(ordinary, 'The blue door is painted.');
  const { read } = reader(conversation, [restricted]);

  const found = await read({ query: 'blue door' });
  expect(found.items.map(({ itemId }: { itemId: string }) => itemId)).toEqual([open]);
  expect(JSON.stringify(found)).not.toContain('4711');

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
