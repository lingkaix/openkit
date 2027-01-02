import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createGate, respondGate } from '../history/gate.js';
import { changeThread, openThread } from '../history/thread-commands.js';
import {
  getThread,
  getTurn,
  listThreads,
  listThreadTurns,
  workspaceHistory,
} from '../history/work-history.js';
import { cancelTurn, createTurn, endTurn, updateThread } from '../history/work-history-writes.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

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
    closed: EMPTY_CLOSED_THREADS,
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

/** A Turn that asked for approval, went on without the answer, and completed. */
async function askAndComplete(threadId: string): Promise<{ turnId: string; requestId: string }> {
  const turnId = await runTurn(threadId);
  const requestId = await ask(threadId, turnId, false);
  await endTurn(core(), turnId, { outcome: 'completed' });
  return { turnId, requestId };
}

function closed(requestId: string) {
  return fixture.workspace
    .prepare(
      `SELECT state, resolution, disposition, delivery, publication_turn_id AS turn,
              invalidation_turn_id AS invalidation
       FROM pending_requests WHERE request_id = ?`
    )
    .get(requestId) as { readonly turn: string | null } & Record<string, unknown>;
}

async function decide(requestId: string, decision: 'granted' | 'denied') {
  const gate = fixture.workspace
    .prepare(
      `SELECT request.thread_id AS threadId, request.raising_turn_id AS turnId,
              request.updated_at AS expectedUpdatedAt, turn.revision AS expectedTurnRevision
       FROM pending_requests AS request JOIN control_turns AS turn ON turn.id = raising_turn_id
       WHERE request_id = ?`
    )
    .get(requestId) as {
    threadId: string;
    turnId: string;
    expectedUpdatedAt: string;
    expectedTurnRevision: number;
  };
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  await respondGate(fixture.dataRoot, target, {
    ...gate,
    approvalRequestId: requestId,
    workspaceId: fixture.workspaceId,
    decision,
    actorId: OWNER,
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'pol_v1',
    },
    requestId: randomUUID(),
    expectedGeneration: 1,
  });
}

it('closes an open request out on a completed Turn of its own when the Thread is archived', async () => {
  // A-PRT-61, A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const { turnId, requestId } = await askAndComplete(id);
  expect(requestRow(requestId)).toMatchObject({ state: 'pending' });

  const archive = randomUUID();
  expect((await change(id, 'archived', archive)).status).toBe('archived');

  expect(requestRow(requestId)).toEqual({
    state: 'ended',
    ending: 'invalidated',
    event: 'thread-archived',
    actor: OWNER,
  });
  const { turn: closeout, delivery } = closed(requestId);
  expect(delivery).toBe('closed-out');
  expect(closeout).not.toBe(turnId);
  expect(await getTurn(core(), closeout as string)).toMatchObject({
    status: 'completed',
    agentId: null,
    triggerSource: { kind: 'system-input' },
    items: [{ type: 'status', status: 'completed', title: 'Request ended' }],
  });
  expect((await getTurn(core(), turnId)).items).toMatchObject([{ type: 'approval-request' }]);
  // The same request again changes nothing, and an open Thread never revives the request.
  await change(id, 'archived', archive);
  expect(await listThreadTurns(core(), id)).toHaveLength(2);
  await change(id, 'active');
  await expect(decide(requestId, 'granted')).rejects.toBeDefined();
});

it('shows a decision that no later Turn received when the Thread is archived', async () => {
  // A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const denied = await askAndComplete(id);
  await decide(denied.requestId, 'denied');
  const granted = await askAndComplete(id);
  await decide(granted.requestId, 'granted');

  await change(id, 'archived');

  const { turn: closeout } = closed(denied.requestId);
  expect(closed(denied.requestId)).toMatchObject({ delivery: 'closed-out', invalidation: null });
  expect(closed(granted.requestId)).toMatchObject({
    disposition: 'denied-not-executed',
    delivery: 'closed-out',
    turn: closeout,
    invalidation: closeout,
  });
  expect((await getTurn(core(), closeout as string)).items).toMatchObject([
    { type: 'approval-decision', decision: 'denied', approvalRequestId: denied.requestId },
    { type: 'approval-decision', decision: 'granted', approvalRequestId: granted.requestId },
    { type: 'status', title: 'Approval ended unused' },
  ]);
  // Nothing is left to close, so another archive adds no Turn.
  await change(id, 'active');
  await change(id, 'archived');
  expect(await listThreadTurns(core(), id)).toHaveLength(3);
});

it('closes out a decision that its running Turn never received', async () => {
  // A-PRT-68, A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const asked: string[] = [];
  for (const decision of ['denied', 'granted'] as const) {
    const turnId = await runTurn(id);
    const requestId = await ask(id, turnId, false);
    await decide(requestId, decision);
    // The Turn did not wait, so its history does not say that it knows the decision.
    expect((await getTurn(core(), turnId)).items).toMatchObject([{ type: 'approval-request' }]);
    await endTurn(core(), turnId, { outcome: 'completed' });
    asked.push(requestId);
  }

  await change(id, 'archived');

  const [denied, granted] = asked.map(closed);
  expect(denied).toMatchObject({ delivery: 'closed-out', invalidation: null });
  expect(granted).toMatchObject({ delivery: 'closed-out', invalidation: denied!.turn });
  expect((await getTurn(core(), denied!.turn as string)).items).toMatchObject([
    { type: 'approval-decision', decision: 'denied' },
    { type: 'approval-decision', decision: 'granted' },
    { type: 'status', title: 'Approval ended unused' },
  ]);
  expect(await listThreadTurns(core(), id)).toHaveLength(3);
});

it('shows the decision of a waiting Turn once, on that Turn', async () => {
  // A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const turnId = await runTurn(id);
  const requestId = await ask(id, turnId, true);
  await decide(requestId, 'denied');
  await cancelTurn(core(), turnId, { outcome: 'cancelled' });
  await change(id, 'archived');
  expect(closed(requestId)).toMatchObject({ delivery: 'closed-out', turn: turnId });
  expect(await listThreadTurns(core(), id)).toHaveLength(1);
  expect((await getTurn(core(), turnId)).items).toMatchObject([
    { type: 'approval-request', approvalRequestId: requestId },
    { type: 'approval-decision', decision: 'denied', approvalRequestId: requestId },
  ]);
});

it('archives by the command alone, and only in the name of the person who asked', async () => {
  // A-PRT-61
  const { id } = await open(OWNER, 'workspace');
  const { requestId } = await askAndComplete(id);
  const archive = (extra: object) =>
    changeThread(as(OWNER), 'archive', {
      ...from(OWNER),
      threadId: id,
      requestId: randomUUID(),
      ...extra,
    });

  await expect(archive(from(MEMBER))).rejects.toMatchObject({ code: 'invalid_request' });
  await expect(archive({ status: 'active' })).rejects.toMatchObject({ code: 'invalid_request' });
  const facts = { status: 'archived' } as object;
  await expect(updateThread(core(), id, facts)).rejects.toMatchObject({ code: 'invalid_request' });
  expect(requestRow(requestId)).toMatchObject({ state: 'pending' });
  expect((await archive({})).status).toBe('archived');
  expect(requestRow(requestId)).toMatchObject({ state: 'ended', actor: OWNER });
});

it('refuses to archive while a Turn is not finished and a request is open', async () => {
  // A-PRT-70
  const { id } = await open(OWNER, 'workspace');
  const earlier = await askAndComplete(id);
  const turnId = await runTurn(id);
  const unchanged = async (...requests: string[]) => {
    await expect(change(id, 'archived')).rejects.toMatchObject({ code: 'thread_busy' });
    for (const requestId of requests)
      expect(requestRow(requestId)).toMatchObject({ state: 'pending' });
    expect((await getThread(core(), id)).status).toBe('active');
  };
  // The running Turn itself asked for nothing.
  await unchanged(earlier.requestId);
  const waiting = await ask(id, turnId, true);
  await unchanged(earlier.requestId, waiting);
  await cancelTurn(core(), turnId, { outcome: 'cancelled' });
  expect((await change(id, 'archived')).status).toBe('archived');
  expect(closed(waiting)).toMatchObject({ delivery: 'closed-out' });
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

it('A-PRT-104: does not repeat a change whose receipt is gone', async () => {
  const { id } = await open(OWNER, 'workspace');
  const [archive, reopen] = [randomUUID(), randomUUID()];
  await change(id, 'archived', archive);
  await change(id, 'active', reopen);
  fixture.workspace.prepare('DELETE FROM idempotency_requests').run();
  // The answer is the Thread as it is now. The later change stays.
  expect(await change(id, 'archived', archive)).toMatchObject({ id, status: 'active' });
  // Nothing keeps what an update asked for, so its key is spent.
  await expect(change(id, 'active', reopen)).rejects.toMatchObject({
    code: 'idempotency_key_conflict',
  });
  expect((await getThread(core(), id)).status).toBe('active');
});
