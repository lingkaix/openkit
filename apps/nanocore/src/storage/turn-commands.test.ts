import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { CoreServices } from '../composition/core-module.js';
import { submitConversationTurn } from '../history/conversation-turns.js';
import { readTurnRow } from '../history/history-records.js';
import { openThread } from '../history/thread-commands.js';
import { type StartCommand, workerInputId } from '../history/turn-command-operations.js';
import { getTurn, listThreadTurns, workspaceHistory } from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import { createAssistantTurns } from '../internal-agents/assistant-turn.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { projectTask } from '../turns/task-projection.js';
import { createTurnAdmission } from '../turns/turn-admission.js';
import { admitStartedTurn, recordTurnInterruption } from '../turns/turn-commands.js';
import { controlStoreFor } from './control-store.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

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
const coverage = { scope: 'server', value: 'on' } as const;

async function open(visibility: 'private' | 'workspace' = 'workspace'): Promise<string> {
  const command = { userId: OWNER, visibility, requestId: randomUUID(), name: 'Plan' };
  return (await openThread(as(OWNER), { ...from(OWNER), ...command })).id;
}

function start(
  threadId: string,
  {
    userId = OWNER,
    requestId = randomUUID(),
    text = 'Do it',
    choices = {},
    command = 'turn.start' as StartCommand,
  } = {}
) {
  return admitStartedTurn(as(userId), command, {
    ...from(userId),
    threadId,
    requestId,
    choices,
    facts: {
      text,
      agentId: 'agent-pi',
      agentProfileId: null,
      configVersion: 1,
      captureCoverage: coverage,
      reasoningEffort: 'high',
    },
  });
}

function interrupt(threadId: string, turnId: string, userId = OWNER, requestId = randomUUID()) {
  return recordTurnInterruption(as(userId), {
    ...from(userId),
    threadId,
    turnId,
    requestId,
  }).then(({ turn }) => turn);
}

const audits = (action: string) =>
  fixture.workspace.prepare('SELECT turn_id FROM audit_events WHERE action = ?').all(action);

it('stores a queued Turn with what the Worker was asked, once for each request', async () => {
  const threadId = await open();
  const requestId = randomUUID();
  const { turn } = await start(threadId, { requestId });
  expect(turn).toMatchObject({ status: 'pending', agentId: 'agent-pi', reasoningEffort: 'high' });
  expect((await getTurn(core(), turn.id)).items).toEqual([
    expect.objectContaining({ id: workerInputId(turn.id), type: 'user-message', text: 'Do it' }),
  ]);

  expect(await start(threadId, { requestId })).toEqual({ turn, replayed: true });
  for (const other of [{ text: 'Do more' }, { choices: { modelId: 'other' } }])
    await expect(start(threadId, { requestId, ...other })).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
  expect(await listThreadTurns(core(), threadId)).toHaveLength(1);
  expect(audits('turn.start')).toEqual([{ turn_id: turn.id }]);
});

it('refuses a second open Turn, a private Thread of another person and an Assistant Thread', async () => {
  const threadId = await open();
  const requestId = randomUUID();
  await start(threadId, { requestId });
  const counts = () => ({
    turns: fixture.workspace.prepare('SELECT count(*) FROM control_turns').pluck().get(),
    entries: fixture.workspace
      .prepare('SELECT count(*) FROM control_product_entries')
      .pluck()
      .get(),
    audits: fixture.workspace.prepare('SELECT count(*) FROM audit_events').pluck().get(),
    receipts: fixture.workspace.prepare('SELECT count(*) FROM idempotency_requests').pluck().get(),
    admissions: fixture.core
      .prepare('SELECT count(*) FROM scheduler_admission_entries')
      .pluck()
      .get(),
  });
  const before = counts();
  await expect(start(threadId)).rejects.toMatchObject({ code: 'thread_busy' });
  // The same request id of another person is another request.
  await expect(start(threadId, { userId: MEMBER, requestId })).rejects.toMatchObject({
    code: 'thread_busy',
  });
  expect(counts()).toEqual(before);
  await expect(start(await open('private'), { userId: MEMBER })).rejects.toMatchObject({
    code: 'not_found',
  });
  const administration = await submitConversationTurn(as(OWNER), {
    ...from(OWNER),
    userId: OWNER,
    entryPath: 'administration',
    threadId: null,
    name: 'Administration',
    agentId: 'administration',
    text: 'Check',
    logicalModelId: null,
    targetRef: 'internal-role:administration',
    requestId: randomUUID(),
    captureCoverage: coverage,
  });
  await expect(start(administration.turn.threadId)).rejects.toMatchObject({
    code: 'invalid_request',
  });
});

it('A-POL-53: starts a Task only in a Thread that the whole Workspace sees', async () => {
  const command = 'task.start';
  await expect(start(await open('private'), { command })).rejects.toMatchObject({
    code: 'shared_thread_required',
  });
  const threadId = await open();
  const requestId = randomUUID();
  const { turn } = await start(threadId, { command, requestId });
  expect(turn).toMatchObject({ status: 'pending', triggerSource: { kind: 'handoff' } });
  expect(await start(threadId, { command, requestId })).toEqual({ turn, replayed: true });
  expect(audits('task.start')).toEqual([{ turn_id: turn.id }]);
});

it('tells how a Task stands, with its answer and its evidence', async () => {
  const threadId = await open();
  const { turn } = await start(threadId, { command: 'task.start' });
  let waiting = false;
  const task = async () =>
    projectTask(as(OWNER), await getTurn(as(OWNER), turn.id), async () => waiting);
  const input = workerInputId(turn.id);
  expect(await task()).toMatchObject({
    turn: { id: turn.id, status: 'pending' },
    state: 'queued',
    completion: null,
    evidence: { itemIds: [input], artifactIds: [], reviewIds: [] },
  });

  await recordTurn(core(), turn.id, { start: true });
  expect((await task()).state).toBe('running');
  const answer = allocateEntityId('it');
  const at = new Date().toISOString();
  await recordTurn(core(), turn.id, {
    items: [
      {
        id: answer,
        owner: core().owner,
        threadId,
        turnId: turn.id,
        type: 'assistant-message',
        status: 'completed',
        text: 'It is done.',
        createdAt: at,
        completedAt: at,
      },
    ],
  });
  await endTurn(core(), turn.id, { outcome: 'completed', error: null });
  expect(await task()).toMatchObject({
    state: 'completed',
    completion: { itemId: answer, text: 'It is done.' },
    evidence: { itemIds: [input, answer] },
  });
  waiting = true;
  expect((await task()).state).toBe('awaiting-human');
});

it('ends a queued Turn at once and lets the Thread go on', async () => {
  const threadId = await open();
  const { turn } = await start(threadId);
  expect(turn.status).toBe('pending');
  const requestId = randomUUID();
  const stopped = await interrupt(threadId, turn.id, OWNER, requestId);
  // [C-T3]
  expect(stopped).toMatchObject({ status: 'cancelled', completedAt: expect.any(String) });
  expect(await interrupt(threadId, turn.id, OWNER, requestId)).toEqual(stopped);
  expect(audits('turn.interrupt')).toEqual([{ turn_id: turn.id }]);
  await start(threadId);
});

it('reports no end of a running Turn before its executor has stopped', async () => {
  const threadId = await open();
  const { turn } = await start(threadId);
  await recordTurn(core(), turn.id, { start: true });
  expect(await interrupt(threadId, turn.id, MEMBER)).toMatchObject({
    status: 'running',
    completedAt: null,
  });
  const error = { code: 'stopped', message: 'A person stopped it.' };
  expect(await endTurn(core(), turn.id, { outcome: 'interrupted', error })).toMatchObject({
    status: 'interrupted',
    error,
  });
  await expect(interrupt(threadId, turn.id)).rejects.toMatchObject({
    code: 'turn_not_interruptible',
    status: 409,
  });
});

/** A running Turn whose Tool call has no result yet. */
async function runTool(threadId: string): Promise<string> {
  const { turn } = await start(threadId);
  await recordTurn(core(), turn.id, {
    start: true,
    items: [
      {
        id: allocateEntityId('it'),
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId,
        turnId: turn.id,
        type: 'tool-call',
        status: 'in_progress',
        tool: 'publish',
        server: null,
        arguments: {},
        result: null,
        error: null,
        durationMs: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
      },
    ],
  });
  return turn.id;
}

it('A-FLT-59: a stop decides the end of a Turn whose Tool may have acted already', async () => {
  const threadId = await open();
  const late = await runTool(threadId);
  const lifecycleState = () =>
    controlStoreFor(fixture.workspace).read((tx) => readTurnRow(tx, core().owner, late)?.state);
  expect(lifecycleState()).toBe('Running');
  expect(await interrupt(threadId, late)).toMatchObject({ status: 'running', completedAt: null });
  // [C-T12]
  expect(lifecycleState()).toBe('Cancelling');
  const failure = { code: 'late', message: 'The Worker failed.' };
  expect(await endTurn(core(), late, { outcome: 'failed', error: failure })).toMatchObject({
    status: 'interrupted',
    error: null,
  });

  const stopped = await runTool(threadId);
  await interrupt(threadId, stopped);
  const error = { code: 'stopped', message: 'A person stopped it.' };
  expect(await endTurn(core(), stopped, { outcome: 'interrupted', error })).toMatchObject({
    status: 'interrupted',
    error,
  });
});

/** The commands of the running server, with a Worker executor that only counts what it is asked. */
function admission(execution: TurnExecution | undefined) {
  const { signal } = new AbortController();
  const { dataRoot, workspaceId } = fixture;
  const commands = createTurnAdmission({ dataRoot } as CoreServices, {
    providerCredentialConfigured: () => false,
    subscriptionAccounts: undefined,
    assistantTurns: createAssistantTurns(dataRoot, signal),
    execution,
  });
  const context = { ...from(OWNER), actorRef: from(OWNER).actor, caller: as(OWNER).caller, signal };
  return {
    stop: (threadId: string, turnId: string, requestId = randomUUID()) =>
      commands.interrupt(
        { workspaceId, threadId, turnId, requestId },
        context as unknown as AdmittedOperationContext
      ),
  };
}

it('A-PRT-27: accepts no stop that nothing on this server can carry out', async () => {
  const { stop } = admission(undefined);
  const threadId = await open();
  const running = await runTool(threadId);
  await expect(stop(threadId, running)).rejects.toMatchObject({ code: 'scheduler_unavailable' });
  expect(audits('turn.interrupt')).toEqual([]);
  expect((await getTurn(core(), running)).status).toBe('running');

  // A queued Turn needs nobody to stop it.
  const other = await open();
  const { turn } = await start(other);
  await stop(other, turn.id);
  expect((await getTurn(core(), turn.id)).status).toBe('cancelled');
});

it('stops the Worker once for a request, and answers its repeat without a Worker', async () => {
  const stopped: string[] = [];
  const execution: TurnExecution = {
    supportedFeatures: [],
    canWait: () => true,
    whileAdmitting: (store) => store(0),
    begin: async () => {},
    stop: async ({ turnId }: { turnId: string }) => void stopped.push(turnId),
    steerability: () => 'unavailable',
    endedAt: () => null,
    startWait: () => null,
    steer: async () => {},
  };
  const threadId = await open();
  const running = await runTool(threadId);
  const requestId = randomUUID();
  await admission(execution).stop(threadId, running, requestId);
  await admission(execution).stop(threadId, running, requestId);
  // The first call was accepted, so its repeat needs nothing that can stop the Turn.
  await admission(undefined).stop(threadId, running, requestId);
  expect(stopped).toEqual([running]);
  expect(audits('turn.interrupt')).toHaveLength(1);
});

it.each([
  ['a Turn that ended', false],
  ['a Turn that still runs', true],
])('A-PRT-105: answers a request to stop %s after its receipt is gone', async (_what, running) => {
  const threadId = await open();
  const startId = randomUUID();
  const { turn } = await start(threadId, { requestId: startId });
  if (running) await recordTurn(core(), turn.id, { start: true });
  const requestId = randomUUID();
  const stopped = await interrupt(threadId, turn.id, OWNER, requestId);
  fixture.workspace.prepare('DELETE FROM idempotency_requests').run();

  const replayed = await recordTurnInterruption(as(OWNER), {
    ...from(OWNER),
    threadId,
    turnId: turn.id,
    requestId,
  });
  expect(replayed).toEqual({ turn: stopped, replayed: true });
  expect(audits('turn.interrupt')).toHaveLength(1);
  // The Turn does not keep every choice of the person, so nothing proves that this asks for the same.
  await expect(start(threadId, { requestId: startId })).rejects.toMatchObject({
    code: 'idempotency_key_conflict',
  });
  // The same request id of another person is another request.
  if (running) {
    const memberStop = await recordTurnInterruption(as(MEMBER), {
      ...from(MEMBER),
      threadId,
      turnId: turn.id,
      requestId,
    });
    expect(memberStop).toMatchObject({ replayed: false, turn: { status: 'running' } });
    expect(audits('turn.interrupt')).toHaveLength(2);
  }
});

it('A-PRT-106: refuses a receipt whose dates contradict each other', async () => {
  const threadId = await open();
  const { turn } = await start(threadId);
  const requestId = randomUUID();
  await interrupt(threadId, turn.id, OWNER, requestId);
  fixture.workspace
    .prepare(`UPDATE idempotency_requests SET expires_at = '2026-01-08T00:00:00.000Z'`)
    .run();
  await expect(interrupt(threadId, turn.id, OWNER, requestId)).rejects.toMatchObject({
    code: 'recovery_required',
  });
});

it('hides a private Turn from a member who tries to stop it', async () => {
  const threadId = await open('private');
  const { turn } = await start(threadId);
  await expect(interrupt(threadId, turn.id, MEMBER)).rejects.toMatchObject({ code: 'not_found' });
  await expect(interrupt(await open(), turn.id)).rejects.toMatchObject({ code: 'not_found' });
  expect(await getTurn(core(), turn.id)).toMatchObject({ status: 'pending' });
});
