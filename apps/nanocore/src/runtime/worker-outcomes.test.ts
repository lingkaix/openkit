import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  answerGate,
  createGate,
  type GateRecord,
  getGate,
  readGateLineage,
  respondGate,
} from '../history/gate.js';
import { deliverOutcomes, onThreadSettled, waitingWorker } from '../history/gate-delivery.js';
import { changeThread, openThread } from '../history/thread-commands.js';
import { getTurn, listThreadTurns, workspaceHistory } from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import {
  admitOutcomeTurn,
  admitStartedTurn,
  readWorkerInput,
  recordInputConsumed,
  recordTurnInterruption,
  submittedInput,
} from '../turns/turn-commands.js';

const USER = 'usr_00000000-0000-7000-8000-000000000001';
const OTHER_USER = 'usr_00000000-0000-7000-8000-000000000002';
const LEASE = 'attempt-1';
const SUBMISSION = { launchId: allocateEntityId('launch'), leaseId: LEASE };
const ACTOR = { kind: 'user' as const, id: USER };
const AGENT = 'agent-pi';
const actorAuthority = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};

let fixture: WorkspaceFixture;
let threadId: string;
/** What each delivery told its listeners about starting another Turn. */
let held: boolean[];
let stopListening: () => void;

beforeEach(async () => {
  fixture = await createWorkspaceFixture([USER, OTHER_USER]);
  const thread = { userId: USER, visibility: 'workspace' as const, name: 'Plan' };
  const sender = { actor: ACTOR, authentication: null };
  threadId = (await openThread(person(), { ...sender, ...thread, requestId: randomUUID() })).id;
  held = [];
  stopListening = onThreadSettled(fixture.dataRoot, (settled) => {
    held.push(settled.held);
  });
});
afterEach(async () => {
  stopListening();
  await fixture.close();
});

const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
const person = (userId = USER) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  });
const target = () => workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
const waiting = () => waitingWorker(fixture.dataRoot, fixture.workspaceId, threadId);
const readerFor = (turn: Awaited<ReturnType<typeof getTurn>>) =>
  person(turn.triggerActor.kind === 'user' ? turn.triggerActor.id : USER);
const inputOf = async (turnId: string) => {
  const turn = await getTurn(core(), turnId);
  return readWorkerInput(readerFor(turn), turn, core()).then((input) => input?.text);
};
/** A real Worker reports the exact input that it processes, with the mark of its lease. */
async function processInput(turnId: string, change: { lease?: string; text?: string } = {}) {
  const turn = await getTurn(core(), turnId);
  const reader = readerFor(turn);
  const text =
    change.text ?? submittedInput((await readWorkerInput(reader, turn, core()))!, SUBMISSION);
  await recordInputConsumed(
    core(),
    turn,
    SUBMISSION,
    {
      submissionId: sha256Hex(change.lease ?? LEASE),
      inputDigest: sha256Hex(text),
    },
    reader,
    core()
  );
}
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
async function write(text: string, agentId = AGENT, userId = USER): Promise<string> {
  const { turn } = await admitStartedTurn(person(userId), 'turn.start', {
    actor: { kind: 'user', id: userId },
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
  return deny(await ask(title));
}

/** Birth writes revision 1 and the start writes the next one. */
const STARTED_TURN_REVISION = 2;
const revisionOf = async (gate: GateRecord) => {
  const lineage = await readGateLineage(fixture.dataRoot, await target(), gate.requestId, {
    actorId: USER,
    actorAuthority,
  });
  expect(lineage?.parentTurnRevision).toEqual(expect.any(Number));
  return lineage!.parentTurnRevision!;
};

/** A Worker asks on behalf of a person, and its Turn ends. */
async function ask(
  title: string,
  userId = USER,
  question?: { readonly prompt: string; readonly questions: readonly unknown[] },
  requesterKind: 'worker' | 'person' = 'worker'
): Promise<GateRecord> {
  const raisingTurnId = await write(`Work on ${title}`, AGENT, userId);
  await start(raisingTurnId);
  const gate = await createGate(fixture.dataRoot, await target(), {
    requestId: allocateEntityId('ar'),
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId,
    requestItemId: allocateEntityId('it'),
    requesterKind,
    ...(requesterKind === 'worker' ? { agentId: AGENT } : {}),
    responsibleUserId: userId,
    expectedGeneration: 1,
    expectedTurnRevision: STARTED_TURN_REVISION,
    ...(question
      ? { kind: 'user-input', ...question }
      : {
          kind: 'approval',
          policyVersionId: 'pol_v1',
          approval: { kind: 'permission', title, description: title },
        }),
    blocking: false,
  });
  await end(raisingTurnId, 'completed');
  return gate;
}

async function answer(gate: GateRecord, answers: Record<string, readonly [string]>) {
  await answerGate(fixture.dataRoot, await target(), {
    userInputRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    answers,
    actorId: USER,
    actorAuthority,
    requestId: randomUUID(),
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: await revisionOf(gate),
  });
}

async function deny(gate: GateRecord): Promise<GateRecord> {
  await respondGate(fixture.dataRoot, await target(), {
    approvalRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId,
    turnId: gate.raisingTurnId,
    decision: 'denied',
    actorId: gate.responsibleUserId,
    actorAuthority,
    requestId: randomUUID(),
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: await revisionOf(gate),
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
  expect(JSON.parse(input!.slice(input!.indexOf('\n[') + 1))).toEqual([
    {
      requestId: gate.requestId,
      request: { kind: 'approval', title: 'Publish?', description: 'Publish?' },
      outcome: 'denied',
    },
  ]);
  expect((await getTurn(core(), next)).items.map(({ type }) => type)).toEqual([
    'user-message',
    'approval-decision',
  ]);
  expect(await deliveryOf(gate)).toBe('frozen');
  await start(next);
  await processInput(next);
  expect(await deliveryOf(gate)).toBe('delivered');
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

it('A-PRT-67: only the report about the exact input of the Turn confirms its outcomes', async () => {
  const gate = await decidedRequest('Publish?');
  const turnId = (await startForOutcomes())!;
  await start(turnId);
  for (const wrong of [{ lease: 'attempt-2' }, { text: 'Another input' }])
    await expect(processInput(turnId, wrong)).rejects.toMatchObject({ code: 'recovery_required' });
  expect(await deliveryOf(gate)).toBe('frozen');
  await processInput(turnId);
  // The Worker repeats a report whose answer it did not get, also when its Turn has ended.
  await end(turnId, 'failed');
  await processInput(turnId);
  expect(await deliveryOf(gate)).toBe('delivered');
});

it('A-PRT-67: the late report of a Worker settles an unknown delivery', async () => {
  const gate = await decidedRequest('Publish?');
  const turnId = (await startForOutcomes())!;
  await start(turnId);
  await end(turnId, 'failed');
  expect(await deliveryOf(gate)).toBe('delivery-unknown');
  await processInput(turnId);
  expect(await deliveryOf(gate)).toBe('delivered');
});

it('A-PRT-65: an Agent sees what it asked with each answer', async () => {
  const options = ['Here', 'There'].map((label) => ({ label, description: label }));
  const questions = [
    { id: 'where', header: 'Place', question: 'Where?', options, isOther: false, isSecret: false },
  ];
  const first = await ask('one', USER, { prompt: 'The report', questions });
  const second = await ask('two', USER, { prompt: 'The backup', questions });
  await answer(first, { where: ['Here'] });
  await answer(second, { where: ['There'] });
  const input = await inputOf((await startForOutcomes())!);
  expect(JSON.parse(input!.slice(input!.indexOf('\n[') + 1))).toEqual(
    [[first, 'The report', 'Here'] as const, [second, 'The backup', 'There'] as const].map(
      ([gate, prompt, choice]) => ({
        requestId: gate.requestId,
        request: { kind: 'question', prompt, questions },
        outcome: 'answered',
        answers: { where: [choice] },
      })
    )
  );
});

it('A-PRT-66: a Turn that Core starts takes the outcomes of one person only', async () => {
  const mine = await ask('Mine?');
  const theirs = await ask('Theirs?', OTHER_USER);
  await deny(mine);
  await deny(theirs);
  const turnId = (await startForOutcomes())!;
  const input = await inputOf(turnId);
  expect(input).toContain(mine.requestId);
  expect(input).not.toContain(theirs.requestId);
  await start(turnId);
  await end(turnId, 'completed');
  expect(await waiting()).toMatchObject({ userId: OTHER_USER });
  // A message of a person takes what is left in the Thread.
  expect(await inputOf(await write('Go on'))).toContain(theirs.requestId);
});

it.each(['completed', 'failed'] as const)(
  'A-PRT-67: an outcome is not sent again when its Turn %s without a report',
  async (ending) => {
    const gate = await decidedRequest('Publish?');
    const turnId = await startForOutcomes();
    await start(turnId!);
    await end(turnId!, ending);
    expect(await deliveryOf(gate)).toBe('delivery-unknown');
    expect(await waiting()).toBeNull();
    expect(await inputOf(await write('Go on'))).toBe('Go on');
  }
);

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

it('A-PRT-66: the Turn of an Agent goes before a Turn that only shows what people asked', async () => {
  const personal = await ask('Personal?', USER, undefined, 'person');
  const gate = await ask('Publish?');
  await deny(personal);
  await deny(gate);
  let started: string | null = null;
  const stop = onThreadSettled(fixture.dataRoot, async () => {
    started ??= await startForOutcomes();
  });
  const later = async () =>
    (await listThreadTurns(core(), threadId)).slice(2).map(({ id, agentId }) => ({ id, agentId }));
  await deliverOutcomes(fixture.dataRoot, fixture.workspaceId, threadId);
  expect(await later()).toEqual([{ id: started, agentId: AGENT }]);
  await start(started!);
  await end(started!, 'completed');
  expect(await later()).toMatchObject([{ id: started }, { agentId: null }]);
  stop();
});

it('A-PRT-68: what people asked is shown also when no Turn of the waiting Agent starts', async () => {
  const personal = await ask('Personal?', USER, undefined, 'person');
  await deny(await ask('Publish?'));
  await deny(personal);
  await deliverOutcomes(fixture.dataRoot, fixture.workspaceId, threadId);
  const laterTurns = (await listThreadTurns(core(), threadId)).slice(2);
  expect(laterTurns).toMatchObject([{ agentId: null }]);
  const localTurn = await getTurn(core(), laterTurns[0]!.id);
  expect(localTurn.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'approval-decision',
        approvalRequestId: personal.requestId,
        decision: 'denied',
      }),
    ])
  );
  expect(await waiting()).not.toBeNull();
});

it('A-PRT-70: an outcome that nobody can receive is only shown in its Thread', async () => {
  const gate = await decidedRequest('Publish?');
  const before = (await listThreadTurns(core(), threadId)).length;
  const lost = { agentId: AGENT, userId: USER };
  await deliverOutcomes(fixture.dataRoot, fixture.workspaceId, threadId, lost);
  const turns = await listThreadTurns(core(), threadId);
  expect(turns).toHaveLength(before + 1);
  const localTurns = turns.filter(({ agentId }) => agentId === null);
  expect(localTurns).toMatchObject([{ status: 'completed' }]);
  const localTurn = await getTurn(core(), localTurns[0]!.id);
  expect(localTurn.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'approval-decision',
        approvalRequestId: gate.requestId,
        decision: 'denied',
      }),
    ])
  );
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

it('A-POL-106: a request that ended with its Turn does not start a new Worker Turn by itself, and a later user Turn carries it', async () => {
  const raisingTurnId = await write('Submit report', AGENT, USER);
  await start(raisingTurnId);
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
    expectedTurnRevision: STARTED_TURN_REVISION,
    policyVersionId: 'pol_v1',
    approval: { kind: 'permission', title: 'Submit report', description: 'Submit report' },
    call: {
      serverId: 'openkit-work',
      toolName: 'work_artifact_submit',
      canonicalArgumentsJson: '{}',
      argumentsDigest: sha256Hex('{}'),
    },
    blocking: false,
  });
  await end(raisingTurnId, 'completed');

  expect(await waiting()).toBeNull();
  expect(await startForOutcomes()).toBeNull();

  const followUp = await write('Try again');
  const input = await inputOf(followUp);
  expect(input).toContain(gate.requestId);
  expect(input).toContain('Its Turn ended before it was answered.');
  expect((await getTurn(core(), followUp)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'status',
        title: 'Request ended',
        causationId: gate.requestItemId,
      }),
    ])
  );
});
