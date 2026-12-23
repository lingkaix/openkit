import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { workspaceHistory } from '../runtime/work-history.js';
import { inlineContentBody } from '../storage/content-body.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createHistoryReadTool } from './history-tool.js';

/*
 * What the history reader may put into an answer for a shared conversation that exists from before:
 * only what everybody who reads that conversation may read. These Threads are written as stored rows,
 * because no public operation opens a shared conversation with the Assistant any more.
 */

const TIME = '2026-12-23T00:00:00.000Z';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000001';

let fixture: StorageFixture;

beforeEach(() => {
  fixture = createStorageFixture([MEMBER]);
});
afterEach(() => fixture.close());

function addThread(visibility: 'workspace' | 'private'): string {
  const id = allocateEntityId('th');
  const owner = { kind: 'workspace', workspaceId: fixture.workspaceId };
  const record = {
    schemaVersion: 1,
    id,
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility,
    ...(visibility === 'private' ? { privateOwnerUserId: MEMBER } : {}),
    createdAt: TIME,
    updatedAt: TIME,
  };
  fixture.workspace
    .prepare(
      `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
       VALUES (?, ?, 'active', 1, 1, ?)`
    )
    .run(id, fixture.workspaceId, JSON.stringify(record));
  return id;
}

function addTurn(threadId: string, status: string): string {
  const id = allocateEntityId('tu');
  fixture.workspace
    .prepare(
      `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
       VALUES (?, ?, ?, 1, 1, ?)`
    )
    .run(
      id,
      threadId,
      status,
      JSON.stringify({
        schemaVersion: 1,
        id,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId,
        triggerActor: { kind: 'user', id: MEMBER },
        externallyInfluenced: false,
        error: null,
        configVersion: null,
        startedAt: TIME,
        completedAt: status === 'Running' ? null : TIME,
        durationMs: null,
      })
    );
  return id;
}

let sequence = 0;
/** One completed Turn with one message of the person in this Thread. */
function say(threadId: string, text: string): string {
  const turnId = addTurn(threadId, 'Completed');
  const owner = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
  const id = allocateEntityId('it');
  const value = {
    type: 'user-message',
    id,
    owner,
    threadId,
    turnId,
    status: 'completed',
    createdAt: TIME,
    completedAt: TIME,
    text,
    schemaVersion: 1,
  };
  fixture.workspace
    .prepare(
      `INSERT INTO control_product_entries
         (kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json, read_metadata_json)
       VALUES ('item', ?, ?, ?, 1, 1, ?, ?, '{}')`
    )
    .run(
      turnId,
      ++sequence,
      id,
      JSON.stringify({ status: 'completed', ...inlineContentBody(owner, JSON.stringify(value)) }),
      JSON.stringify({ id, threadId, turnId, type: 'user-message' })
    );
  return id;
}

/** The reader of a run in `conversation`, for a person whose Policy restricts these Threads. */
function reader(conversation: string, restrictedThreadIds: readonly string[]) {
  const caller: StorageCaller = {
    kind: 'user',
    userId: MEMBER,
    isDeploymentAdministrator: false,
    closed: { threadIds: [], restrictedThreadIds, workspaceIds: [] },
  };
  const tool = createHistoryReadTool({
    turnId: addTurn(conversation, 'Running'),
    outputThreadId: conversation,
    audience: { userId: MEMBER, includesPrivate: false },
    readAs: (use) => use(workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller)),
  });
  return async (value: object) => {
    const result = await tool.execute(value, {
      signal: new AbortController().signal,
      toolOccurrence: 1,
    } as Parameters<typeof tool.execute>[1]);
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    return JSON.parse(text);
  };
}

it('shows a shared conversation nothing of a Thread that its Policy opens to some members only', async () => {
  const conversation = addThread('workspace');
  const restricted = addThread('workspace');
  const ordinary = addThread('workspace');
  const secret = say(restricted, 'The blue door code is 4711.');
  const open = say(ordinary, 'The blue door is painted.');
  const read = reader(conversation, [restricted]);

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
  const conversation = addThread('workspace');
  const ordinary = addThread('workspace');
  const long = `blue door ${'x'.repeat(8000)}`;
  const ids = Array.from({ length: 20 }, () => say(ordinary, long));
  const read = reader(conversation, []);
  const found = await read({ query: 'blue door', limit: 20 });
  expect(found.items).toHaveLength(20);
  expect(
    Buffer.byteLength(JSON.stringify(found.items.map(({ text }: { text: string }) => text)))
  ).toBeLessThanOrEqual(32 * 1024 + 20 * 2);
  expect(found.items[0]).toMatchObject({ truncated: true });
  const first = ids[0] as string;
  const whole = await read({
    range: { threadId: ordinary, firstItemId: first, lastItemId: first },
  });
  expect(whole.items.map(({ text }: { text: string }) => text).join('')).toBe(long);
});
