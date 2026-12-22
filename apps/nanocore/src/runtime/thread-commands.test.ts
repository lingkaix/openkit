import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createGate } from './gate.js';
import { changeThread, openThread } from './thread-commands.js';
import { getThread, getTurn, listThreads, workspaceHistory } from './work-history.js';
import { createTurn, endTurn, updateThread } from './work-history-writes.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';

let fixture: StorageFixture;

beforeEach(() => {
  fixture = createStorageFixture([OWNER, MEMBER]);
});
afterEach(() => fixture.close());

const as = (userId: string) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
  });
const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const from = (userId: string) => ({
  actor: { kind: 'user' as const, id: userId },
  authentication: null,
});

function open(
  userId: string,
  visibility: 'private' | 'workspace',
  requestId = randomUUID(),
  name = 'Plan'
) {
  return openThread(as(userId), { ...from(userId), userId, visibility, requestId, name });
}

function change(threadId: string, status: 'active' | 'archived', requestId = randomUUID()) {
  const command = status === 'archived' ? ('archive' as const) : ('update' as const);
  return changeThread(as(OWNER), command, { ...from(OWNER), threadId, status, requestId });
}

function audits(): string[] {
  return (
    fixture.workspace.prepare('SELECT action FROM audit_events ORDER BY rowid').all() as {
      action: string;
    }[]
  ).map(({ action }) => action);
}

async function runTurn(threadId: string): Promise<string> {
  const { id } = await createTurn(core(), {
    turn: {
      id: allocateEntityId('tu'),
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: { kind: 'user', id: OWNER },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Do it',
    start: true,
  });
  return id;
}

/** Raises one approval; a blocking one lets its Turn wait for the decision. */
async function ask(threadId: string, turnId: string, blocking: boolean): Promise<string> {
  const { revision } = fixture.workspace
    .prepare('SELECT revision FROM control_turns WHERE id = ?')
    .get(turnId) as { revision: number };
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const { requestId } = await createGate(fixture.dataRoot, target, {
    requestId: allocateEntityId('ar'),
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: OWNER,
    expectedGeneration: 1,
    expectedTurnRevision: revision,
    policyVersionId: 'pol_v1',
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
    blocking,
  });
  return requestId;
}

function requestRow(requestId: string) {
  return fixture.workspace
    .prepare(
      `SELECT state, ending, invalidating_event AS event, ending_actor_id AS actor
       FROM pending_requests WHERE request_id = ?`
    )
    .get(requestId);
}

it('answers a repeated request with the same Thread and records it once', async () => {
  const requestId = randomUUID();
  const first = await open(OWNER, 'workspace', requestId);
  expect(await open(OWNER, 'workspace', requestId)).toEqual(first);
  await expect(open(OWNER, 'workspace', requestId, 'Other')).rejects.toMatchObject({
    code: 'idempotency_key_conflict',
  });
  expect(await listThreads(core())).toHaveLength(1);
  expect(audits()).toEqual(['thread.create']);
  expect((await open(OWNER, 'workspace')).id).not.toBe(first.id);
});

it('keeps one private conversation for each person, also for two first requests at once', async () => {
  const [first, second] = await Promise.all([open(OWNER, 'private'), open(OWNER, 'private')]);
  expect(second.id).toBe(first.id);
  expect(first).toMatchObject({ visibility: 'private', privateOwnerUserId: OWNER });
  const other = await open(MEMBER, 'private');
  expect(other.id).not.toBe(first.id);
  await expect(getThread(as(MEMBER), first.id)).rejects.toThrow('Thread not found');
});

it('continues the private conversation that exists, with its name and its status', async () => {
  const { id } = await open(OWNER, 'private');
  await change(id, 'archived');
  expect(await open(OWNER, 'private', randomUUID(), 'Another name')).toMatchObject({
    id,
    name: 'Plan',
    status: 'archived',
  });
});

it('hides a private Thread from the commands of another member', async () => {
  const { id } = await open(MEMBER, 'private');
  await expect(change(id, 'archived')).rejects.toMatchObject({ code: 'not_found' });
  expect((await getThread(core(), id)).status).toBe('active');
});

it('ends a waiting request and its Turn when the Thread is archived', async () => {
  // A-PRT-61
  const { id } = await open(OWNER, 'workspace');
  const turnId = await runTurn(id);
  const requestId = await ask(id, turnId, true);

  expect((await change(id, 'archived')).status).toBe('archived');

  expect(requestRow(requestId)).toEqual({
    state: 'ended',
    ending: 'invalidated',
    event: 'thread-archived',
    actor: OWNER,
  });
  expect((await getTurn(core(), turnId)).status).toBe('cancelled');
  expect(audits()).toContain('thread.archive');
  await change(id, 'active');
  expect(requestRow(requestId)).toMatchObject({ state: 'ended' });
});

it('archives by the command alone, and only in the name of the person who asked', async () => {
  // A-PRT-61
  const { id } = await open(OWNER, 'workspace');
  const requestId = await ask(id, await runTurn(id), true);
  const archive = (extra: object) =>
    changeThread(as(OWNER), 'archive', {
      ...from(OWNER),
      threadId: id,
      requestId: randomUUID(),
      ...extra,
    });

  await expect(archive(from(MEMBER))).rejects.toMatchObject({ code: 'invalid_request' });
  await expect(archive({ status: 'active' })).rejects.toMatchObject({ code: 'invalid_request' });
  expect(requestRow(requestId)).toMatchObject({ state: 'pending' });
  expect((await archive({})).status).toBe('archived');
  expect(requestRow(requestId)).toMatchObject({ state: 'ended', actor: OWNER });
});

it('refuses to archive while a working Turn has an open request', async () => {
  // A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const requestId = await ask(id, await runTurn(id), false);
  await expect(change(id, 'archived')).rejects.toMatchObject({ code: 'thread_busy' });
  expect(requestRow(requestId)).toMatchObject({ state: 'pending' });
  expect((await getThread(core(), id)).status).toBe('active');
});

it('ends a request that its completed Turn left open when the Thread is archived', async () => {
  // A-PRT-61
  const { id } = await open(OWNER, 'workspace');
  const turnId = await runTurn(id);
  const requestId = await ask(id, turnId, false);
  await endTurn(core(), turnId, { outcome: 'completed' });
  expect(requestRow(requestId)).toMatchObject({ state: 'pending' });
  expect((await change(id, 'archived')).status).toBe('archived');
  expect(requestRow(requestId)).toMatchObject({ event: 'thread-archived', actor: OWNER });
});

it('refuses to archive while an approved call has no result', async () => {
  // A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const requestId = await ask(id, await runTurn(id), true);
  fixture.workspace
    .prepare(
      `UPDATE pending_requests SET state = 'resolved', resolution = 'granted', claim = 'claimed'
       WHERE request_id = ?`
    )
    .run(requestId);
  await expect(change(id, 'archived')).rejects.toMatchObject({ code: 'request_executing' });
});

it('does not repeat a change whose receipt expired', async () => {
  const { id } = await open(OWNER, 'workspace');
  const requestId = randomUUID();
  await change(id, 'archived', requestId);
  await updateThread(core(), id, { status: 'active' });
  fixture.workspace
    .prepare(
      `UPDATE idempotency_requests SET created_at = '2026-01-01T00:00:00.000Z',
         expires_at = '2026-01-08T00:00:00.000Z' WHERE request_id = ?`
    )
    .run(requestId);
  await expect(change(id, 'archived', requestId)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  expect((await getThread(core(), id)).status).toBe('active');
});
