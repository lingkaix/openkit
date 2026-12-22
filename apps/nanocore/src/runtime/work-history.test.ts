import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { type ContentOwner, contentMount, inlineContentBody } from '../storage/content-body.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  getActiveTurn,
  getItem,
  getThread,
  getTurn,
  getTurnEvents,
  listThreads,
  listThreadTurnMetadata,
  serverHistory,
  workspaceHistory,
} from './work-history.js';

const TIME = '2026-12-22T00:00:00.000Z';
const MEMBER = user('usr_00000000-0000-7000-8000-000000000001');
const OTHER_MEMBER = user('usr_00000000-0000-7000-8000-000000000002');
const OUTSIDER = user('usr_00000000-0000-7000-8000-000000000003');
const ADMINISTRATOR = { ...OUTSIDER, isDeploymentAdministrator: true };

function user(userId: string) {
  return { kind: 'user' as const, userId, isDeploymentAdministrator: false };
}

let fixture: StorageFixture;
let dataRoot: string;
let workspace: StorageFixture['workspace'];
let core: StorageFixture['core'];
let WORKSPACE_ID: string;
let OWNER: ContentOwner;

beforeEach(() => {
  fixture = createStorageFixture([MEMBER.userId, OTHER_MEMBER.userId]);
  ({ dataRoot, workspace, core, workspaceId: WORKSPACE_ID } = fixture);
  OWNER = { kind: 'workspace', workspaceId: WORKSPACE_ID };
});

afterEach(() => fixture.close());

function addThread(audience: Record<string, unknown>, owner: ContentOwner = OWNER): string {
  const id = allocateEntityId('th');
  const record = {
    schemaVersion: 1,
    id,
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: owner.kind === 'server' ? 'administration' : 'conversation',
    createdAt: TIME,
    updatedAt: TIME,
    futureField: 'kept',
    ...audience,
  };
  (owner.kind === 'server' ? core : workspace)
    .prepare(
      `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
       VALUES (?, ?, 'active', 1, 1, ?)`
    )
    .run(id, owner.kind === 'workspace' ? owner.workspaceId : null, JSON.stringify(record));
  return id;
}

function addTurn(threadId: string, status: string, extra: Record<string, unknown> = {}): string {
  const id = allocateEntityId('tu');
  workspace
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
        owner: OWNER,
        threadId,
        triggerActor: { kind: 'user', id: MEMBER.userId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        ...extra,
      })
    );
  return id;
}

function addEntry(
  kind: 'item' | 'event',
  threadId: string,
  turnId: string,
  position: { sequence: number; id: string; revision?: number },
  value: Record<string, unknown>,
  asFile = false
): void {
  const body = JSON.stringify({ ...value, schemaVersion: 1 });
  let content = inlineContentBody(OWNER, asFile ? '' : body);
  if (asFile) {
    const digest = sha256Hex(body);
    const { root } = contentMount(dataRoot, OWNER);
    mkdirSync(join(root, 'sha256'), { recursive: true });
    writeFileSync(join(root, 'sha256', digest), body);
    content = {
      reference: {
        knowledgeBaseId: null,
        contentDigest: `sha256:${digest}`,
        locator: { ownerScope: OWNER, mount: 'backend-evidence', path: `sha256/${digest}` },
        range: null,
        availability: 'available',
      },
      byteLength: Buffer.byteLength(body),
      mediaType: 'application/json',
    };
  }
  workspace
    .prepare(
      `INSERT INTO control_product_entries
         (kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json, read_metadata_json)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, '{}')`
    )
    .run(
      kind,
      turnId,
      position.sequence,
      position.id,
      position.revision ?? 1,
      JSON.stringify(kind === 'item' ? { status: value.status, ...content } : content),
      JSON.stringify({ id: position.id, threadId, turnId, type: value.type })
    );
}

function message(id: string, threadId: string, turnId: string, text: string) {
  return {
    type: 'assistant-message',
    id,
    owner: OWNER,
    threadId,
    turnId,
    status: 'completed',
    createdAt: TIME,
    completedAt: TIME,
    text,
  };
}

const as = (caller: StorageCaller) => workspaceHistory(dataRoot, WORKSPACE_ID, caller);

it('shows a private Thread and its Turns only to its owner, an administrator and Core', async () => {
  const shared = addThread({ visibility: 'workspace' });
  const secret = addThread({ visibility: 'private', privateOwnerUserId: MEMBER.userId });
  const turnId = addTurn(secret, 'Running');

  for (const caller of [MEMBER, ADMINISTRATOR, CORE_CALLER]) {
    expect((await getThread(as(caller), secret)).id).toBe(secret);
    expect((await getTurn(as(caller), turnId)).id).toBe(turnId);
    expect((await listThreads(as(caller))).map((thread) => thread.id).sort()).toEqual(
      [shared, secret].sort()
    );
  }
  expect((await listThreads(as(OTHER_MEMBER))).map((thread) => thread.id)).toEqual([shared]);
  await expect(getThread(as(OTHER_MEMBER), secret)).rejects.toThrow(StoreRecordNotFoundError);
  await expect(getTurn(as(OTHER_MEMBER), turnId)).rejects.toThrow(StoreRecordNotFoundError);
  await expect(getTurnEvents(as(OTHER_MEMBER), turnId)).rejects.toThrow(StoreRecordNotFoundError);
  await expect(listThreadTurnMetadata(as(OTHER_MEMBER), secret)).rejects.toThrow(
    StoreRecordNotFoundError
  );
  expect(await getActiveTurn(as(OTHER_MEMBER), secret)).toBeNull();
  await expect(getThread(as(OUTSIDER), shared)).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
});

it('reads the current revision of each Item in creation order, from the row or from its file', async () => {
  const threadId = addThread({ visibility: 'workspace' });
  const turnId = addTurn(threadId, 'Running');
  const [first, second] = [allocateEntityId('it'), allocateEntityId('it')];
  const large = 'x'.repeat(70_000);
  addEntry(
    'item',
    threadId,
    turnId,
    { sequence: 1, id: first },
    message(first, threadId, turnId, 'draft')
  );
  addEntry(
    'item',
    threadId,
    turnId,
    { sequence: 2, id: second },
    message(second, threadId, turnId, large),
    true
  );
  addEntry(
    'item',
    threadId,
    turnId,
    { sequence: 3, id: first, revision: 2 },
    message(first, threadId, turnId, 'final')
  );

  const turn = await getTurn(as(MEMBER), turnId);
  expect(turn.status).toBe('running');
  expect(turn.items.map((item) => [item.id, (item as { text: string }).text])).toEqual([
    [first, 'final'],
    [second, large],
  ]);
  expect(await getItem(as(MEMBER), second)).toMatchObject({ text: large });
});

it('reads every Item and event of a Turn that is longer than one page', async () => {
  const threadId = addThread({ visibility: 'workspace' });
  const turnId = addTurn(threadId, 'Running');
  const ids = Array.from({ length: 300 }, () => allocateEntityId('it'));
  const text = 'y'.repeat(10_000);
  ids.forEach((id, index) => {
    const position = index + 1;
    addEntry(
      'item',
      threadId,
      turnId,
      { sequence: position, id },
      message(id, threadId, turnId, text)
    );
    addEntry(
      'event',
      threadId,
      turnId,
      { sequence: position, id: `${turnId}:${position}` },
      {
        protocolVersion: '1',
        event: 'item.delta',
        sequence: position,
        requestId: null,
        timestamp: TIME,
        workspaceId: WORKSPACE_ID,
        threadId,
        turnId,
        data: {
          type: 'item-delta',
          itemId: id,
          itemType: 'assistant-message',
          deltaKind: 'text-delta',
          delta: 'a',
        },
      }
    );
  });
  expect((await getTurn(as(MEMBER), turnId)).items.map((item) => item.id)).toEqual(ids);
  const sequences = async (options: { after?: number; last?: number }) =>
    (await getTurnEvents(as(MEMBER), turnId, options)).map((event) => event.sequence);
  expect(await sequences({})).toHaveLength(300);
  expect(await sequences({ last: 2 })).toEqual([299, 300]);
  expect(await sequences({ after: 298 })).toEqual([299, 300]);
});

it('refuses a stored Item whose bytes do not match its digest', async () => {
  const threadId = addThread({ visibility: 'workspace' });
  const turnId = addTurn(threadId, 'Running');
  const id = allocateEntityId('it');
  addEntry(
    'item',
    threadId,
    turnId,
    { sequence: 1, id },
    message(id, threadId, turnId, 'original')
  );
  workspace
    .prepare(
      `UPDATE control_product_entries SET content_json = replace(content_json, 'original', 'tampered')`
    )
    .run();
  await expect(getItem(as(MEMBER), id)).rejects.toMatchObject({ code: 'recovery_required' });
});

it('reads server-owned Threads from the Core database for administrators and Core only', async () => {
  const id = addThread({ visibility: 'server' }, { kind: 'server' });
  expect((await getThread(serverHistory(dataRoot, ADMINISTRATOR), id)).id).toBe(id);
  expect((await getThread(serverHistory(dataRoot, CORE_CALLER), id)).id).toBe(id);
  await expect(getThread(serverHistory(dataRoot, MEMBER), id)).rejects.toMatchObject({
    code: 'forbidden',
  });
});
