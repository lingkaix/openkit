import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { settleInterruptedCommands } from '../history/approved-commands.js';
import { listUnfinishedCoreTurns, submitConversationTurn } from '../history/conversation-turns.js';
import {
  type CreateGateInput,
  createGate,
  type GateRecord,
  getGate,
  respondGate,
  withdrawGate,
} from '../history/gate.js';
import { deliverOutcomes, recoverOutcomes, waitingWorker } from '../history/gate-delivery.js';
import { changeThread, openThread } from '../history/thread-commands.js';
import { getTurn, listThreadTurns, workspaceHistory } from '../history/work-history.js';
import { cancelTurn, createTurn, endTurn } from '../history/work-history-writes.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const ACTOR = { kind: 'user' as const, id: USER };
const AUTHORITY = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};
const READER = { actorId: USER, actorAuthority: AUTHORITY };

let fixture: StorageFixture;
let threadId: string;
let raisingTurnId: string;

beforeEach(async () => {
  fixture = createStorageFixture([USER]);
  const sender = { actor: ACTOR, authentication: null };
  const thread = { userId: USER, visibility: 'workspace' as const, name: 'Plan' };
  threadId = (await openThread(person(), { ...sender, ...thread, requestId: randomUUID() })).id;
  raisingTurnId = await runTurn();
});
afterEach(() => fixture.close());

const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const person = () =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId: USER,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  });
const target = () => workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
const deliver = () => deliverOutcomes(fixture.dataRoot, fixture.workspaceId, threadId);

async function runTurn(agentId?: string): Promise<string> {
  const { id } = await createTurn(core(), {
    turn: {
      id: allocateEntityId('tu'),
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: ACTOR,
      ...(agentId ? { agentId } : {}),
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

function revisionOf(turnId: string): number {
  const row = fixture.workspace.prepare('SELECT revision FROM control_turns WHERE id = ?');
  return (row.get(turnId) as { revision: number }).revision;
}

async function ask(turnId: string, options: Partial<CreateGateInput> = {}): Promise<GateRecord> {
  return createGate(fixture.dataRoot, await target(), {
    requestId: allocateEntityId('ar'),
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'person',
    responsibleUserId: USER,
    expectedGeneration: 1,
    expectedTurnRevision: revisionOf(turnId),
    policyVersionId: 'pol_v1',
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
    blocking: false,
    ...options,
  });
}

async function decide(gate: GateRecord, decision: 'granted' | 'denied'): Promise<void> {
  await respondGate(fixture.dataRoot, await target(), {
    approvalRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    turnId: raisingTurnId,
    decision,
    actorId: USER,
    actorAuthority: AUTHORITY,
    requestId: randomUUID(),
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: revisionOf(raisingTurnId),
  });
}

/** Turns after the one that raised the requests. */
async function laterTurns() {
  const turns = await listThreadTurns(core(), threadId);
  const later = turns.filter((turn) => turn.id !== raisingTurnId);
  return Promise.all(later.map((turn) => getTurn(core(), turn.id)));
}

it('shows a decision once, on a later Turn, and leaves the Turn that asked as it ended', async () => {
  // A-PRT-65, A-PRT-68
  const gate = await ask(raisingTurnId);
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  const ended = await getTurn(core(), raisingTurnId);
  await decide(gate, 'denied');
  await Promise.all([deliver(), deliver()]);
  await deliver();
  expect(await laterTurns()).toEqual([
    expect.objectContaining({
      status: 'completed',
      items: [
        expect.objectContaining({
          type: 'approval-decision',
          approvalRequestId: gate.requestId,
          decision: 'denied',
          actor: ACTOR,
        }),
      ],
    }),
  ]);
  expect(await getTurn(core(), raisingTurnId)).toEqual(ended);
});

it('waits for the running Turn of the Thread, and shows the decision when that Turn ends', async () => {
  // A-PRT-66
  const gate = await ask(raisingTurnId);
  await decide(gate, 'granted');
  await deliver();
  expect(await laterTurns()).toEqual([]);
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  expect(await laterTurns()).toMatchObject([{ items: [{ approvalRequestId: gate.requestId }] }]);
});

it('shows after a restart what an earlier process decided', async () => {
  const gate = await ask(raisingTurnId);
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  await decide(gate, 'granted');
  await recoverOutcomes(fixture.dataRoot);
  await recoverOutcomes(fixture.dataRoot);
  expect(await laterTurns()).toMatchObject([{ items: [{ approvalRequestId: gate.requestId }] }]);
});

it('puts more than sixteen outcomes on more than one Turn', async () => {
  // A-PRT-67
  for (let index = 0; index < 17; index += 1) await decide(await ask(raisingTurnId), 'denied');
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  await deliver();
  const shown = (await laterTurns()).map((turn) => turn.items.length);
  expect(shown.sort((a, b) => b - a)).toEqual([16, 1]);
});

it('leaves the outcome of an agent for the next Turn of that agent', async () => {
  const gate = await ask(raisingTurnId, { requesterKind: 'worker', agentId: 'codex' });
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  await decide(gate, 'granted');
  await deliver();
  expect(await laterTurns()).toEqual([]);
  expect(await waitingWorker(fixture.dataRoot, fixture.workspaceId, threadId)).toMatchObject({
    agentId: 'codex',
    userId: USER,
  });
});

it('starts no Worker for a request that only its own Turn ended', async () => {
  // A-POL-106
  const gate = await ask(raisingTurnId, {
    requesterKind: 'worker',
    agentId: 'codex',
    call: { ...CALL, serverId: 'openkit-work', toolName: 'work_artifact_submit' },
  });
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  expect(await getGate(fixture.dataRoot, await target(), gate.requestId, READER)).toMatchObject({
    state: 'ended',
    invalidatingEvent: 'turn_ended',
  });
  expect(await waitingWorker(fixture.dataRoot, fixture.workspaceId, threadId)).toBeNull();
});

const CALL = {
  serverId: 'mcp_srv_1',
  toolName: 'workspace.exec',
  canonicalArgumentsJson: '{"cmd":"ls"}',
  argumentsDigest: sha256CanonicalJson({ cmd: 'ls' }),
};

it('adds nothing for a decision that the waiting Turn received itself', async () => {
  // A-PRT-64
  const gate = await ask(raisingTurnId, { blocking: true });
  await decide(gate, 'denied');
  await cancelTurn(core(), raisingTurnId, { outcome: 'cancelled' });
  await deliver();
  await recoverOutcomes(fixture.dataRoot);
  expect(await laterTurns()).toEqual([]);
  expect(await getGate(fixture.dataRoot, await target(), gate.requestId, READER)).toMatchObject({
    delivery: 'undelivered',
  });
});

it('shows with the archive what became of an approved call whose Turn ended first', async () => {
  // A-PRT-60, A-PRT-68
  const gate = await ask(raisingTurnId, { blocking: true, requesterKind: 'worker', call: CALL });
  await decide(gate, 'granted');
  await cancelTurn(core(), raisingTurnId, { outcome: 'cancelled' });
  await settleInterruptedCommands(fixture.dataRoot);
  await changeThread(person(), 'archive', {
    actor: ACTOR,
    authentication: null,
    threadId,
    requestId: randomUUID(),
  });
  expect(await laterTurns()).toMatchObject([
    { status: 'completed', items: [{ type: 'tool-call', status: 'failed', tool: CALL.toolName }] },
  ]);
});

it.each(['person', 'automation'] as const)('takes no captured call from a %s', async (kind) => {
  await expect(ask(raisingTurnId, { requesterKind: kind, call: CALL })).rejects.toMatchObject({
    code: 'invalid_request',
  });
});

it('says who withdrew a request, and when', async () => {
  // A-PRT-68
  const gate = await ask(raisingTurnId);
  const {
    record: { endedAt },
  } = await withdrawGate(fixture.dataRoot, await target(), {
    pendingRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: revisionOf(raisingTurnId),
    actorId: USER,
    actorAuthority: AUTHORITY,
    requestId: randomUUID(),
  });
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  const [turn] = await laterTurns();
  expect(turn?.items).toMatchObject([{ type: 'status', title: 'Request withdrawn' }]);
  const [item] = turn!.items as { summary: string }[];
  expect(item!.summary).toContain(USER);
  expect(item!.summary).toContain(endedAt);
});

it.each([
  { shown: 'by the Turn that waited', blocking: true },
  { shown: 'by a later Turn', blocking: false },
])('repeats a withdrawal whose receipt has expired, shown $shown', async ({ blocking }) => {
  // A-PRT-105, A-PRT-106
  const gate = await ask(raisingTurnId, { blocking });
  const command = {
    pendingRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: revisionOf(raisingTurnId),
    actorId: USER,
    actorAuthority: AUTHORITY,
    requestId: randomUUID(),
    now: '2026-01-01T00:00:00.000Z',
  };
  const withdraw = async () => withdrawGate(fixture.dataRoot, await target(), command);
  const { record } = await withdraw();
  const expire = fixture.workspace.prepare(
    `UPDATE idempotency_requests SET created_at = '2026-01-01T00:00:00.000Z',
       expires_at = '2026-01-08T00:00:00.000Z' WHERE request_id = ?`
  );
  expect(expire.run(command.requestId).changes).toBe(1);
  const repeated = {
    replayed: true,
    record: { requestId: gate.requestId, endedAt: record.endedAt },
  };
  expect(await withdraw()).toMatchObject(repeated);
  if (!blocking) {
    await endTurn(core(), raisingTurnId, { outcome: 'completed' });
    expect(await laterTurns()).toHaveLength(1);
    expect(await withdraw()).toMatchObject(repeated);
  }
  // What the Audit tells has to agree, or nothing is proved.
  fixture.workspace
    .prepare(`UPDATE audit_events SET outcome = 'succeeded' WHERE action = 'gate.withdraw'`)
    .run();
  await expect(withdraw()).rejects.toMatchObject({ code: 'recovery_required' });
});

it.each(['assistant', 'goal-coordinator', 'administration-agent'])(
  'does not take a waiting Turn for its own because its Agent is called %s',
  async (agentId) => {
    await endTurn(core(), raisingTurnId, { outcome: 'completed' });
    const waiting = await runTurn(agentId);
    await ask(waiting, { requesterKind: 'worker', blocking: true });
    expect(await listUnfinishedCoreTurns(core())).toEqual({ turns: [], damaged: [] });
  }
);

it('finds the conversation Turn that a stopped process left', async () => {
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  const { turn } = await submitConversationTurn(person(), {
    actor: ACTOR,
    authentication: null,
    requestId: randomUUID(),
    userId: USER,
    entryPath: 'administration',
    threadId: null,
    name: 'Administration',
    agentId: 'administration-agent',
    text: 'Summarize the server.',
    logicalModelId: null,
    targetRef: 'administration',
    captureCoverage: { scope: 'server', value: 'off' },
  });
  expect(await listUnfinishedCoreTurns(core())).toMatchObject({
    turns: [{ id: turn.id }],
    damaged: [],
  });
});
