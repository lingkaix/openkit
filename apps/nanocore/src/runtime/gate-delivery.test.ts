import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { listUnfinishedConversationTurns, submitConversationTurn } from './conversation-turns.js';
import { type CreateGateInput, createGate, type GateRecord, respondGate } from './gate.js';
import { deliverOutcomes, recoverOutcomes } from './gate-delivery.js';
import { openThread } from './thread-commands.js';
import { getTurn, listThreadTurns, workspaceHistory } from './work-history.js';
import { createTurn, endTurn } from './work-history-writes.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const ACTOR = { kind: 'user' as const, id: USER };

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
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'pol_v1',
    },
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
  const gates: GateRecord[] = [];
  for (let index = 0; index < 17; index += 1) gates.push(await ask(raisingTurnId));
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  for (const gate of gates) await decide(gate, 'denied');
  await deliver();
  const shown = (await laterTurns()).map((turn) => turn.items.length);
  expect(shown.sort((a, b) => b - a)).toEqual([16, 1]);
});

it('leaves the outcome of an agent for the next Turn of that agent', async () => {
  const gate = await ask(raisingTurnId, { requesterKind: 'worker' });
  await endTurn(core(), raisingTurnId, { outcome: 'completed' });
  await decide(gate, 'granted');
  await deliver();
  expect(await laterTurns()).toEqual([]);
});

it.each(['assistant', 'goal-coordinator', 'administration-agent'])(
  'does not take a waiting Turn for its own because its Agent is called %s',
  async (agentId) => {
    await endTurn(core(), raisingTurnId, { outcome: 'completed' });
    const waiting = await runTurn(agentId);
    await ask(waiting, { requesterKind: 'worker', blocking: true });
    expect(await listUnfinishedConversationTurns(core())).toEqual([]);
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
  expect(await listUnfinishedConversationTurns(core())).toMatchObject([{ id: turn.id }]);
});
