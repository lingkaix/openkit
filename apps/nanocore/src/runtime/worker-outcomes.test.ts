import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createGate, type GateRecord, getGate, respondGate } from './gate.js';
import { deliverOutcomes, onThreadSettled, waitingWorker } from './gate-delivery.js';
import { changeThread, openThread } from './thread-commands.js';
import {
  admitOutcomeTurn,
  admitStartedTurn,
  readWorkerInput,
  recordTurnInterruption,
} from './turn-commands.js';
import { getTurn, listThreadTurns, workspaceHistory } from './work-history.js';
import { endTurn, recordTurn } from './work-history-writes.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const ACTOR = { kind: 'user' as const, id: USER };
const AGENT = 'agent-pi';
const actorAuthority = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};

let fixture: StorageFixture;
let threadId: string;
/** What each delivery told its listeners about starting another Turn. */
let held: boolean[];
let stopListening: () => void;

beforeEach(async () => {
  fixture = createStorageFixture([USER]);
  const thread = { userId: USER, visibility: 'workspace' as const, name: 'Plan' };
  const sender = { actor: ACTOR, authentication: null };
  threadId = (await openThread(person(), { ...sender, ...thread, requestId: randomUUID() })).id;
  held = [];
  stopListening = onThreadSettled(fixture.dataRoot, (settled) => held.push(settled.held));
});
afterEach(async () => {
  stopListening();
  await fixture.close();
});

const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const person = () =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId: USER,
    isDeploymentAdministrator: false,
  });
const target = () => workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
const waiting = () => waitingWorker(fixture.dataRoot, fixture.workspaceId, threadId);
const inputOf = async (turnId: string) =>
  readWorkerInput(core(), await getTurn(core(), turnId)).then((input) => input?.text);
const deliveryOf = async ({ requestId }: GateRecord) => {
  const reader = { actorId: USER, actorAuthority };
  return (await getGate(fixture.dataRoot, await target(), requestId, reader))?.delivery;
};

const facts = (agentId: string) => ({
  agentId,
  agentProfileId: null,
  configVersion: 1,
  captureCoverage: { scope: 'server', value: 'on' } as const,
});

/** A person writes to an Agent. */
async function write(text: string, agentId = AGENT): Promise<string> {
  const { turn } = await admitStartedTurn(person(), 'turn.start', {
    actor: ACTOR,
    authentication: null,
    requestId: randomUUID(),
    threadId,
    choices: {},
    facts: { ...facts(agentId), text },
  });
  return turn.id;
}

/** Core starts the Agent for outcomes alone. */
async function startForOutcomes(): Promise<string | null> {
  const turnId = allocateEntityId('tu');
  const command = { threadId, turnId, userId: USER, facts: { ...facts(AGENT), text: null } };
  return (await admitOutcomeTurn(person(), command)) ? turnId : null;
}

const start = (turnId: string) => recordTurn(core(), turnId, { start: true });
const end = (turnId: string, outcome: 'completed' | 'failed') =>
  endTurn(core(), turnId, {
    outcome,
    ...(outcome === 'failed' ? { error: { code: 'worker_failed', message: 'It failed.' } } : {}),
  });

/** A Worker asked, ended its Turn, and the person decided. */
async function decidedRequest(title: string): Promise<GateRecord> {
  const raisingTurnId = await write(`Work on ${title}`);
  await start(raisingTurnId);
  const revision = () =>
    (
      fixture.workspace
        .prepare('SELECT revision FROM control_turns WHERE id = ?')
        .get(raisingTurnId) as { revision: number }
    ).revision;
  const gate = await createGate(fixture.dataRoot, await target(), {
    requestId: allocateEntityId('ar'),
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    agentId: AGENT,
    responsibleUserId: USER,
    expectedGeneration: 1,
    expectedTurnRevision: revision(),
    policyVersionId: 'pol_v1',
    approval: { kind: 'permission', title, description: title },
    blocking: false,
  });
  await end(raisingTurnId, 'completed');
  await respondGate(fixture.dataRoot, await target(), {
    approvalRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    turnId: raisingTurnId,
    decision: 'denied',
    actorId: USER,
    actorAuthority,
    requestId: randomUUID(),
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: revision(),
  });
  held = [];
  return gate;
}

it('A-PRT-65, A-PRT-68: the next Turn of the same Agent takes an outcome as input, and shows it once', async () => {
  const gate = await decidedRequest('Publish?');
  const other = await write('Hello', 'agent-other');
  expect(await inputOf(other)).toBe('Hello');
  await start(other);
  await end(other, 'completed');
  expect(await waiting()).toMatchObject({ agentId: AGENT, userId: USER });

  const next = await write('Go on');
  const input = await inputOf(next);
  expect(input).toMatch(/^Go on\n\n/);
  expect(input).toContain(`Request ${gate.requestId} (Publish?):\nIt was denied.`);
  expect((await getTurn(core(), next)).items.map(({ type }) => type)).toEqual([
    'user-message',
    'approval-decision',
  ]);
  expect(await deliveryOf(gate)).toBe('frozen');
  await start(next);
  await end(next, 'completed');
  expect(await deliveryOf(gate)).toBe('delivered');
  expect(await waiting()).toBeNull();
  expect(await inputOf(await write('More'))).toBe('More');
});

it('A-PRT-66: Core starts one Turn for an outcome, and none for nothing', async () => {
  const gate = await decidedRequest('Publish?');
  const turnId = await startForOutcomes();
  expect(await startForOutcomes()).toBeNull();
  const turn = await getTurn(core(), turnId!);
  expect(turn).toMatchObject({
    status: 'pending',
    triggerActor: ACTOR,
    triggerSource: { kind: 'approval-resolution' },
    items: [{ type: 'approval-decision', approvalRequestId: gate.requestId }],
  });
  await start(turnId!);
  await end(turnId!, 'completed');
  expect(await startForOutcomes()).toBeNull();
});

it('A-PRT-67: an outcome is not sent again when nobody knows whether the Worker got it', async () => {
  const gate = await decidedRequest('Publish?');
  const turnId = await startForOutcomes();
  await start(turnId!);
  await end(turnId!, 'failed');
  expect(await deliveryOf(gate)).toBe('delivery-unknown');
  expect(await waiting()).toBeNull();
  expect(await inputOf(await write('Go on'))).toBe('Go on');
});

it('A-PRT-66, A-PRT-68: a Turn that never started gives its outcome back, and none follows it at once', async () => {
  const gate = await decidedRequest('Publish?');
  const first = await startForOutcomes();
  await end(first!, 'failed');
  expect(held).toEqual([true]);
  expect(await deliveryOf(gate)).toBe('undelivered');

  // The next Turn gets the outcome. The Thread shows it already.
  const second = await write('Go on');
  expect(await inputOf(second)).toContain(gate.requestId);
  expect((await getTurn(core(), second)).items).toHaveLength(1);
  // A Turn that a person asked for does not hold back the next one.
  held = [];
  const { turn } = await recordTurnInterruption(person(), {
    actor: ACTOR,
    authentication: null,
    requestId: randomUUID(),
    threadId,
    turnId: second,
  });
  expect(turn.completedAt).not.toBeNull();
  expect(held).toEqual([false]);
  expect(await waiting()).not.toBeNull();
});

it('A-PRT-70: an outcome that nobody can receive is only shown in its Thread', async () => {
  const gate = await decidedRequest('Publish?');
  const before = (await listThreadTurns(core(), threadId)).length;
  const lost = { agentId: AGENT, userId: USER };
  await deliverOutcomes(fixture.dataRoot, fixture.workspaceId, threadId, lost);
  const turns = await listThreadTurns(core(), threadId);
  expect(turns).toHaveLength(before + 1);
  expect(turns.filter(({ agentId }) => agentId === null)).toMatchObject([{ status: 'completed' }]);
  expect(await deliveryOf(gate)).toBe('closed-out');
  expect(await waiting()).toBeNull();
  expect(await startForOutcomes()).toBeNull();
});

it('A-PRT-70: an archived Thread keeps no outcome open', async () => {
  const gate = await decidedRequest('Publish?');
  await end((await startForOutcomes())!, 'failed');
  await changeThread(person(), 'archive', {
    actor: ACTOR,
    authentication: null,
    requestId: randomUUID(),
    threadId,
  });
  expect(await deliveryOf(gate)).toBe('closed-out');
});
