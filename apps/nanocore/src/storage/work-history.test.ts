import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  SELECT_PRIVATE_CONVERSATION_THREADS,
  SELECT_THREAD_SEGMENT_CHAIN,
} from '../history/history-records.js';
import { openThread } from '../history/thread-commands.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../history/thread-segmentation.js';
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
} from '../history/work-history.js';
import { findPrivateAssistantTimelineAsync } from '../knowledge/user-memory-service.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { type ContentOwner, contentMount, inlineContentBody } from './content-body.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS, type StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const TIME = '2026-12-22T00:00:00.000Z';
const MEMBER = user('usr_00000000-0000-7000-8000-000000000001');
const OTHER_MEMBER = user('usr_00000000-0000-7000-8000-000000000002');
const OUTSIDER = user('usr_00000000-0000-7000-8000-000000000003');
const ADMINISTRATOR = { ...OUTSIDER, isDeploymentAdministrator: true };

function user(userId: string) {
  return {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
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

function addPrivateSegment(extra: Record<string, unknown>, id = allocateEntityId('th')): string {
  const record = {
    schemaVersion: 1,
    id,
    owner: OWNER,
    name: 'Private Assistant',
    preview: 'Private Assistant',
    status: 'active',
    entryPath: 'conversation',
    threadSource: 'conversation',
    visibility: 'private',
    privateOwnerUserId: MEMBER.userId,
    segment: 0,
    segmentation: DEFAULT_THREAD_SEGMENTATION,
    createdAt: TIME,
    updatedAt: TIME,
    ...extra,
  };
  workspace
    .prepare(
      `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
       VALUES (?, ?, 'active', 1, 1, ?)`
    )
    .run(id, WORKSPACE_ID, JSON.stringify(record));
  return id;
}

it('finds the private Assistant Timeline head without reading unrelated Threads or Task/Goal children below it', async () => {
  const seg0 = addPrivateSegment({ segment: 0, createdAt: '2026-12-22T00:00:00.000Z' });
  const seg1 = addPrivateSegment({
    segment: 1,
    parentThreadId: seg0,
    createdAt: '2026-12-22T00:01:00.000Z',
  });
  const seg2 = addPrivateSegment({
    segment: 2,
    parentThreadId: seg1,
    createdAt: '2026-12-22T00:02:00.000Z',
  });

  // Damaged unrelated Thread AND damaged Task/Goal Threads directly below and nested below the conversation.
  const unrelatedDamaged = addThread({ visibility: 'workspace', entryPath: 'conversation' });
  const childTaskDamaged = addThread({
    visibility: 'workspace',
    entryPath: 'conversation',
    threadSource: 'worker',
    segment: 0,
    segmentation: DEFAULT_THREAD_SEGMENTATION,
    parentThreadId: seg0,
  });
  const childGoalDamaged = addThread({
    visibility: 'workspace',
    entryPath: 'conversation',
    parentThreadId: seg2,
  });
  const nestedGoalTaskDamaged = addThread({
    visibility: 'workspace',
    entryPath: 'conversation',
    threadSource: 'worker',
    parentThreadId: childGoalDamaged,
  });
  for (const damagedId of [
    unrelatedDamaged,
    childTaskDamaged,
    childGoalDamaged,
    nestedGoalTaskDamaged,
  ]) {
    workspace
      .prepare(
        `UPDATE control_threads SET record_json = json_set(record_json, '$.schemaVersion', 99) WHERE id = ?`
      )
      .run(damagedId);
  }

  const found = await findPrivateAssistantTimelineAsync(
    dataRoot,
    WORKSPACE_ID,
    MEMBER.userId,
    MEMBER
  );
  expect(found?.id).toBe(seg2);

  const opened = await openThread(as(MEMBER), {
    actor: { kind: 'user', id: MEMBER.userId },
    authentication: null,
    userId: MEMBER.userId,
    name: 'Private Assistant',
    visibility: 'private',
    requestId: randomUUID(),
  });
  expect(opened.id).toBe(seg2);
});

it('never creates a second private conversation when Policy restricts the existing one', async () => {
  const seg0 = addPrivateSegment({ segment: 0, createdAt: '2026-12-22T00:00:00.000Z' });
  const seg1 = addPrivateSegment({
    segment: 1,
    parentThreadId: seg0,
    createdAt: '2026-12-22T00:01:00.000Z',
  });
  const seg2 = addPrivateSegment({
    segment: 2,
    parentThreadId: seg1,
    createdAt: '2026-12-22T00:02:00.000Z',
  });
  const countPrivate = () =>
    Number(
      workspace
        .prepare(
          `SELECT COUNT(*) FROM control_threads
           WHERE json_extract(record_json, '$.entryPath') = 'conversation'
             AND json_extract(record_json, '$.visibility') = 'private'
             AND json_extract(record_json, '$.privateOwnerUserId') = ?`
        )
        .pluck()
        .get(MEMBER.userId)
    );

  // Case A: Segment 0 (and its direct child seg1) is closed while seg2 is visible — both callers find seg2 and create nothing.
  const partialCaller: StorageCaller = {
    ...MEMBER,
    closed: { threadIds: [seg0], restrictedThreadIds: [seg0], workspaceIds: [] },
  };
  expect(
    (await findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, partialCaller))
      ?.id
  ).toBe(seg2);
  const openedVisible = await openThread(as(partialCaller), {
    actor: { kind: 'user', id: MEMBER.userId },
    authentication: null,
    userId: MEMBER.userId,
    name: 'Private Assistant',
    visibility: 'private',
    requestId: randomUUID(),
  });
  expect(openedVisible.id).toBe(seg2);
  expect(countPrivate()).toBe(3);

  // Case B: All segments of the non-deterministic-ID conversation are closed — lookup returns undefined and openThread refuses without creating a second conversation.
  const allClosedCaller: StorageCaller = {
    ...MEMBER,
    closed: {
      threadIds: [seg0, seg1, seg2],
      restrictedThreadIds: [seg0, seg1, seg2],
      workspaceIds: [],
    },
  };
  expect(
    await findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, allClosedCaller)
  ).toBeUndefined();
  await expect(
    openThread(as(allClosedCaller), {
      actor: { kind: 'user', id: MEMBER.userId },
      authentication: null,
      userId: MEMBER.userId,
      name: 'Private Assistant',
      visibility: 'private',
      requestId: randomUUID(),
    })
  ).rejects.toMatchObject({ code: 'not_found' });
  expect(countPrivate()).toBe(3);
});

it('keeps private Timeline visibility, oldest-root tie-breaking, and segment contradiction refusals', async () => {
  const newer = addPrivateSegment(
    { segment: 0, createdAt: '2026-12-22T00:05:00.000Z' },
    'th_00000000-0000-7000-8000-000000000001'
  );
  const olderB = addPrivateSegment(
    { segment: 0, createdAt: '2026-12-22T00:00:00.000Z' },
    'th_00000000-0000-7000-8000-000000000003'
  );
  const olderA = addPrivateSegment(
    { segment: 0, createdAt: '2026-12-22T00:00:00.000Z' },
    'th_00000000-0000-7000-8000-000000000002'
  );
  const seg1 = addPrivateSegment({
    segment: 1,
    parentThreadId: olderA,
    createdAt: '2026-12-22T00:01:00.000Z',
  });
  expect(newer).toBeDefined();
  expect(olderB).toBeDefined();

  // Ordering: oldest createdAt with code-unit id tie-break wins and follows segment chain.
  expect(
    (await findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, MEMBER))?.id
  ).toBe(seg1);
  // Visibility: another member sees nothing; outsider is denied; administrator and Core see the head.
  expect(
    await findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, OTHER_MEMBER)
  ).toBeUndefined();
  await expect(
    findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, OUTSIDER)
  ).rejects.toMatchObject({ code: 'workspace_access_denied' });
  expect(
    (await findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, ADMINISTRATOR))
      ?.id
  ).toBe(seg1);
  expect(
    (await findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, CORE_CALLER))
      ?.id
  ).toBe(seg1);

  // Contradiction 1: two segment successors at segment 1 -> recovery_required.
  const fork = addPrivateSegment({
    segment: 1,
    parentThreadId: olderA,
    createdAt: '2026-12-22T00:02:00.000Z',
  });
  await expect(
    findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, MEMBER)
  ).rejects.toThrow('recovery_required');
  workspace.prepare('DELETE FROM control_threads WHERE id = ?').run(fork);

  // Contradiction 2: segment ordinal gap (1 -> 3) -> recovery_required.
  const gap = addPrivateSegment({
    segment: 3,
    parentThreadId: seg1,
    createdAt: '2026-12-22T00:03:00.000Z',
  });
  await expect(
    findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, MEMBER)
  ).rejects.toThrow('recovery_required');
  workspace.prepare('DELETE FROM control_threads WHERE id = ?').run(gap);

  // Contradiction 3: segment child with another audience (workspace visibility) -> recovery_required.
  const wrongAudience = addPrivateSegment({
    segment: 2,
    parentThreadId: seg1,
    visibility: 'workspace',
    privateOwnerUserId: undefined,
    createdAt: '2026-12-22T00:03:00.000Z',
  });
  await expect(
    findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, MEMBER)
  ).rejects.toThrow('recovery_required');
  workspace.prepare('DELETE FROM control_threads WHERE id = ?').run(wrongAudience);

  // Contradiction 4: cyclic segment edge (olderA <-> seg1, both segment > 0) -> recovery_required.
  workspace.prepare('DELETE FROM control_threads WHERE id IN (?, ?)').run(newer, olderB);
  const olderARecord = JSON.parse(
    String(
      workspace.prepare('SELECT record_json FROM control_threads WHERE id = ?').pluck().get(olderA)
    )
  ) as Record<string, unknown>;
  workspace
    .prepare('UPDATE control_threads SET record_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...olderARecord, segment: 2, parentThreadId: seg1 }), olderA);
  await expect(
    findPrivateAssistantTimelineAsync(dataRoot, WORKSPACE_ID, MEMBER.userId, MEMBER)
  ).rejects.toThrow('recovery_required');
});

it('uses both partial control_threads indexes in the query plans for private conversation lookup and segment walk', () => {
  const rootPlan = workspace
    .prepare(`EXPLAIN QUERY PLAN ${SELECT_PRIVATE_CONVERSATION_THREADS}`)
    .all(MEMBER.userId)
    .map((row) => String((row as { detail?: unknown }).detail ?? ''))
    .join('\n');
  expect(rootPlan).toContain('control_threads_private_conversation_idx');
  expect(rootPlan).not.toMatch(/\bSCAN control_threads\b/u);

  const chainPlan = workspace
    .prepare(`EXPLAIN QUERY PLAN ${SELECT_THREAD_SEGMENT_CHAIN}`)
    .all(JSON.stringify([allocateEntityId('th')]))
    .map((row) => String((row as { detail?: unknown }).detail ?? ''))
    .join('\n');
  expect(chainPlan).toContain('control_threads_parent_segment_idx');
  expect(chainPlan).not.toMatch(/\bSCAN (?:child|control_threads)\b/u);
});
