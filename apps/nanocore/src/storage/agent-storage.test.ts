import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { stopAgent, stopAgentEffects } from '../history/agent-stop.js';
import { agentOperations } from '../history/agent-storage.js';
import { createGate, respondGate } from '../history/gate.js';
import { getTurn, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { assertLifecycleEffects, declareLifecycleEffects } from './lifecycle-commit-p03.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const caller = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
const other = { ...caller, userId: 'usr_00000000-0000-7000-8000-000000000002' };
const now = '2026-12-22T00:00:00.000Z';
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([caller.userId, other.userId]);
});
afterEach(() => fixture.close());
async function setup() {
  const { workspaceId, dataRoot, workspace } = fixture;
  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadId = allocateEntityId('th');
  await createThread(scope, {
    id: threadId,
    owner,
    entryPath: 'conversation',
    name: 'Chat',
    preview: 'Chat',
    status: 'active',
    visibility: 'private',
    privateOwnerUserId: caller.userId,
    createdAt: now,
    updatedAt: now,
  });
  const turn = {
    id: allocateEntityId('tu'),
    owner,
    threadId,
    triggerActor: { kind: 'user' as const, id: caller.userId },
    error: null,
    configVersion: null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
  const scopeKey = JSON.stringify([workspaceId, 1, 'chat', threadId]);
  function agent() {
    const row = workspace
      .prepare<[string], { scopes: string }>(
        'SELECT agent_scopes_json AS scopes FROM control_threads WHERE id=?'
      )
      .get(threadId);
    return JSON.parse(row!.scopes)[scopeKey];
  }
  function corruptActiveTurn(activeTurnId: string) {
    const current = agent();
    workspace
      .prepare('UPDATE control_threads SET agent_scopes_json=? WHERE id=?')
      .run(JSON.stringify({ [scopeKey]: { ...current, active_turn_id: activeTurnId } }), threadId); // write-time-exception: corrupt active_turn_id to test T5 slot mismatch refusal
  }
  function corruptStoppingAgent(activeTurnId: string) {
    const current = agent();
    workspace.prepare('UPDATE control_threads SET agent_scopes_json=? WHERE id=?').run(
      JSON.stringify({
        [scopeKey]: { ...current, state: 'Stopping', active_turn_id: activeTurnId },
      }),
      threadId
    ); // write-time-exception: inject Stopping state while a queued Turn exists on the same Thread because createTurn enforces thread_busy
  }
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const start = (
    changes: Partial<{
      workspaceId: string;
      scopeKey: string;
      caller: typeof caller;
      expectedRevision: number;
      requestId: string;
    }> = {}
  ) =>
    getCoreStorageClient(dataRoot).write(target, agentOperations.ops.start, {
      workspaceId,
      scopeKey,
      caller,
      expectedRevision: agent().revision,
      requestId: randomUUID(),
      ...changes,
    });
  function stop(leavesTurn = false) {
    const key = { threadId, scopeKey };
    controlStoreFor(workspace).write((tx) => {
      const writer = { tx, owner, contentRoot: null, now, requestId: randomUUID(), generation: 1 };
      declareLifecycleEffects(tx, stopAgentEffects(writer, key, leavesTurn));
      stopAgent(writer, key, '2026-12-22T00:00:30.000Z', leavesTurn);
      assertLifecycleEffects(tx);
    });
  }
  async function becomeActive() {
    const prior = { ...turn, id: allocateEntityId('tu'), agentId: 'writer' };
    await createTurn(scope, { turn: prior, preview: 'seed', start: true });
    await endTurn(scope, prior.id, { outcome: 'completed' });
  }
  async function becomeStopped() {
    await becomeActive();
    stop();
  }
  return {
    scope,
    scopeKey,
    turn,
    agent,
    start,
    stop,
    becomeActive,
    becomeStopped,
    corruptActiveTurn,
    corruptStoppingAgent,
  };
}

it('the start of a queued Turn starts its stopped chat Agent and gives it the Turn', async () => {
  const { scope, turn, becomeStopped, agent } = await setup();
  await becomeStopped();
  await createTurn(scope, { turn: { ...turn, agentId: 'writer' }, preview: 'queue', start: false });
  await recordTurn(scope, turn.id, { start: true });
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: turn.id });
  expect(await getTurn(scope, turn.id)).toMatchObject({ status: 'running' });
  await endTurn(scope, turn.id, { outcome: 'completed' });
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: null });
});

it('the start of a queued Turn is refused while its Agent is stopping, and changes nothing', async () => {
  const { scope, turn, becomeActive, corruptStoppingAgent, agent } = await setup();
  await becomeActive();
  await createTurn(scope, { turn: { ...turn, agentId: 'writer' }, preview: 'queue', start: false });
  const ending = allocateEntityId('tu');
  corruptStoppingAgent(ending);
  const stoppingRevision = agent().revision;
  await expect(recordTurn(scope, turn.id, { start: true })).rejects.toMatchObject({
    code: 'conflict',
  });
  expect(agent()).toMatchObject({
    state: 'Stopping',
    active_turn_id: ending,
    revision: stoppingRevision,
  });
  expect(await getTurn(scope, turn.id)).toMatchObject({ status: 'pending', startedAt: null });
});

it('the first T1 claims a late-bound Agent, freezes its identity and releases only at the terminal edge', async () => {
  const { scope, turn, agent } = await setup();
  await createTurn(scope, { turn, preview: 'queue', start: false });
  await recordTurn(scope, turn.id, { start: true, facts: { agentId: 'writer' } });
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: turn.id, revision: 1 });
  await expect(recordTurn(scope, turn.id, { facts: { agentId: 'another' } })).rejects.toMatchObject(
    { code: 'conflict' }
  );
  await endTurn(scope, turn.id, { outcome: 'completed' });
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: null, revision: 2 });
});

it('a user-selected Assistant name does not prove a Core-run Turn', async () => {
  const { scope, turn, becomeStopped, agent } = await setup();
  await becomeStopped();
  await createTurn(scope, { turn: { ...turn, agentId: 'assistant' }, preview: 'run', start: true });
  // A Core-run Turn holds no Agent.
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: turn.id });
});

it('T5 protects the exact slot through the wait and on resume', async () => {
  const { scope, turn, corruptActiveTurn, agent } = await setup();
  const { workspaceId, dataRoot, workspace } = fixture;
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  await createTurn(scope, { turn: { ...turn, agentId: 'writer' }, preview: 'run', start: true });
  const revision = () =>
    workspace
      .prepare<[string], { revision: number }>('SELECT revision FROM control_turns WHERE id=?')
      .get(turn.id)!.revision;
  const gate = await createGate(dataRoot, target, {
    requestId: allocateEntityId('ar'),
    workspaceId,
    threadId: turn.threadId,
    raisingTurnId: turn.id,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: caller.userId,
    expectedGeneration: 1,
    expectedTurnRevision: revision(),
    policyVersionId: 'pol_v1',
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
  });
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: turn.id, revision: 1 });
  const respond = () =>
    respondGate(dataRoot, target, {
      approvalRequestId: gate.requestId,
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
      decision: 'denied',
      actorId: caller.userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
      requestId: randomUUID(),
      expectedUpdatedAt: gate.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: revision(),
    });
  corruptActiveTurn(allocateEntityId('tu'));
  await expect(respond()).rejects.toMatchObject({ status: 409 });
  expect(workspace.prepare('SELECT state FROM pending_requests').pluck().get()).toBe('pending');
  corruptActiveTurn(turn.id);
  await respond();
  await recordTurn(scope, turn.id, { start: true });
  expect(agent()).toMatchObject({ state: 'Active', active_turn_id: turn.id, revision: 1 });
  await endTurn(scope, turn.id, { outcome: 'completed' });
  expect(agent()).toMatchObject({ active_turn_id: null, revision: 2 });
});

it('A1 stops an idle Agent without rewriting a repeated stop', async () => {
  const { becomeActive, agent, stop } = await setup();
  await becomeActive();
  const activeRevision = agent().revision;
  stop();
  stop();
  // [C-A1]
  expect(agent()).toMatchObject({
    state: 'Stopped',
    revision: activeRevision + 1,
    active_turn_id: null,
  });
});

it('A2 and A3 cancel the exact running Turn and settle the claim in one commit', async () => {
  const { scope, turn, agent, stop } = await setup();
  await createTurn(scope, { turn: { ...turn, agentId: 'writer' }, preview: 'run', start: true });
  stop();
  expect(agent()).toMatchObject({ state: 'Stopped', revision: 3, active_turn_id: null });
  // [C-T11]
  expect(await getTurn(scope, turn.id)).toMatchObject({ status: 'cancelled' });
});

it('A3 settles a stopping Agent in the same write as its Turn', async () => {
  const { scope, turn, stop, agent } = await setup();
  await createTurn(scope, { turn: { ...turn, agentId: 'writer' }, preview: 'run', start: true });
  stop(true);
  const stoppingRevision = agent().revision;
  await endTurn(scope, turn.id, {
    outcome: 'failed',
    error: { code: 'worker_error', message: 'Worker stopped.' },
  });
  // [C-A3]
  expect(agent()).toMatchObject({
    state: 'Stopped',
    revision: stoppingRevision + 1,
    active_turn_id: null,
  });
});

it('A4 enforces a closed Thread on first start and on replay', async () => {
  const { becomeStopped, agent, start, turn } = await setup();
  const threadIds = [turn.threadId];
  const closed = {
    ...caller,
    closed: { threadIds, restrictedThreadIds: threadIds, workspaceIds: [] },
  };
  await becomeStopped();
  const stoppedRevision = agent().revision;
  const requestId = randomUUID();
  await expect(
    start({ caller: closed, expectedRevision: stoppedRevision, requestId })
  ).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
  expect(agent()).toMatchObject({ state: 'Stopped', revision: stoppedRevision });
  await start({ expectedRevision: stoppedRevision, requestId });
  await expect(
    start({ caller: closed, expectedRevision: stoppedRevision, requestId })
  ).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
  expect(agent()).toMatchObject({ state: 'Active', revision: stoppedRevision + 1 });
});

it('A4 starts an idle retained Chat Agent once, checks current visibility on replay, and preserves Thread revision', async () => {
  const { scopeKey, becomeStopped, agent, start } = await setup();
  await becomeStopped();
  const stoppedRevision = agent().revision;
  const requestId = randomUUID();
  const revision = () =>
    fixture.workspace.prepare('SELECT revision FROM control_threads').pluck().get();
  const before = revision();
  await expect(
    start({ caller: other, expectedRevision: stoppedRevision, requestId })
  ).rejects.toMatchObject({ code: 'workspace_access_denied' });
  await expect(start({ expectedRevision: stoppedRevision - 1, requestId })).rejects.toMatchObject({
    code: 'agent_start_conflict',
  });
  await expect(
    start({
      scopeKey: scopeKey.replace('chat', 'task'),
      expectedRevision: stoppedRevision,
      requestId,
    })
  ).rejects.toMatchObject({
    code: 'agent_start_conflict',
  });
  await expect(
    start({
      scopeKey: scopeKey.replace(',1,', ',2,'),
      expectedRevision: stoppedRevision,
      requestId,
    })
  ).rejects.toMatchObject({
    code: 'agent_start_conflict',
  });
  const expected = { scopeKey, state: 'Active', revision: stoppedRevision + 1 };
  expect((await start({ expectedRevision: stoppedRevision, requestId })).value).toEqual(expected);
  expect((await start({ expectedRevision: stoppedRevision, requestId })).value).toEqual(expected);
  // [C-A4]
  expect(agent()).toMatchObject({
    state: 'Active',
    revision: stoppedRevision + 1,
    active_turn_id: null,
  });
  expect(revision()).toBe(before);
  expect(
    fixture.workspace
      .prepare("SELECT count(*) FROM lifecycle_original_commits WHERE edge_id='A4'")
      .pluck()
      .get()
  ).toBe(1);
  fixture.workspace.exec("UPDATE workspace_members SET status='removed',removed_at=updated_at");
  await expect(start({ expectedRevision: stoppedRevision, requestId })).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
});
