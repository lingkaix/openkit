import { type HumanAttentionRow, ListHumanAttentionResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  type CreateGateInput,
  createGate,
  readGateLineage,
  withdrawGate,
} from '../history/gate.js';
import { pendingRequestAttention } from '../history/history-attention.js';
import {
  type CommandIntentChecks,
  createCommandIntentCheck,
  passesCommandIntentCheck,
} from '../history/pending-request-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { type AttentionSource, createAttentionOperations } from './attention.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const ADMINISTRATOR = 'usr_00000000-0000-7000-8000-000000000003';
const TIME = '2026-12-22T00:00:00.000Z';

let fixture: WorkspaceFixture;

beforeEach(async () => {
  fixture = await createWorkspaceFixture([OWNER, MEMBER, ADMINISTRATOR]);
});
afterEach(() => fixture.close());

const target = () =>
  workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' as const });
const authority = (userId: string) => ({
  isDeploymentAdministrator: userId === ADMINISTRATOR,
  policyPermits: true,
  policyVersionId: 'pol_v1',
});

/** Starts one running Turn of the owner in a new Thread. */
async function work(visibility: 'workspace' | 'private' = 'workspace') {
  const { dataRoot, workspaceId } = fixture;
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  await createThread(history, {
    id: threadId,
    owner,
    name: 'A Thread',
    preview: 'A Thread',
    status: 'active',
    entryPath: 'conversation',
    visibility,
    ...(visibility === 'private' ? { privateOwnerUserId: OWNER } : {}),
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
  await createTurn(history, {
    turn: {
      id: turnId,
      owner,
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
  return { threadId, turnId };
}

/** A Turn the owner has just started. Birth is revision 1 and the start is the next one. */
const STARTED_TURN_REVISION = 2;

/** Asks the owner for an approval, or for what `input` describes. */
async function ask(
  { threadId, turnId }: { threadId: string; turnId: string },
  input: Partial<CreateGateInput> = {}
) {
  return createGate(fixture.dataRoot, await target(), {
    requestId: allocateEntityId('ar'),
    workspaceId: fixture.workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: OWNER,
    expectedGeneration: 1,
    expectedTurnRevision: STARTED_TURN_REVISION,
    policyVersionId: 'pol_v1',
    ...(input.kind === 'user-input'
      ? {}
      : { approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' } }),
    ...input,
  });
}

const question = (text: string, isSecret = false) => ({
  kind: 'user-input' as const,
  questions: [{ id: 'q1', header: 'Choice', question: text, isOther: true, isSecret, options: [] }],
});

/** Lists as one person, through the operation and its public response schema. */
async function list(
  userId: string,
  { checks = {}, other }: { checks?: CommandIntentChecks; other?: AttentionSource } = {}
) {
  const check = createCommandIntentCheck(checks);
  const pending: AttentionSource = (request) =>
    pendingRequestAttention(
      fixture.dataRoot,
      request,
      { actorId: userId, actorAuthority: authority(userId) },
      (gate) => passesCommandIntentCheck(() => check(gate, { userId, kind: 'local' }))
    );
  const operations = createAttentionOperations(fixture.dataRoot, [
    pending,
    ...(other ? [other] : []),
  ]);
  const context = {
    caller: {
      kind: 'user',
      userId,
      isDeploymentAdministrator: userId === ADMINISTRATOR,
      closed: EMPTY_CLOSED_THREADS,
    },
  } as unknown as AdmittedOperationContext;
  const response = await operations['attention.list'](
    { workspaceId: fixture.workspaceId },
    context as never
  );
  return ListHumanAttentionResponseSchema.parse(response).items;
}

const enabled = (row: HumanAttentionRow) =>
  row.actions.filter(({ disabled }) => !disabled).map(({ kind }) => kind);

it('offers a request to the person who decides it, and to nobody else', async () => {
  const run = await work();
  const { requestId } = await ask(run);
  const [row, ...others] = await list(OWNER);
  expect(others).toEqual([]);
  expect(row).toMatchObject({
    id: `approval:${requestId}`,
    ...run,
    title: 'Publish?',
    summary: 'Publish the page.',
    blocking: true,
    turnsSince: 0,
    origin: { startedBy: { kind: 'user', id: OWNER }, viewerStartedRun: true },
  });
  expect(enabled(row!)).toEqual([
    'grant_approval',
    'deny_approval',
    'withdraw_request',
    'open_thread',
  ]);
  expect(await list(MEMBER)).toEqual([]);
});

it('offers an administrator the requests of every person', async () => {
  await ask(await work());
  await ask(await work(), question('Which region?'));
  const [approval, answer] = await list(ADMINISTRATOR);
  expect(approval!.origin).toMatchObject({ viewerStartedRun: false });
  expect(enabled(approval!)).toContain('grant_approval');
  expect(enabled(answer!)).toContain('answer_question');
});

it('shows the text of a question, but never that of a secret one', async () => {
  await ask(await work(), question('Which region?'));
  await ask(await work(), question('What is the door code?', true));
  const rows = await list(OWNER);
  expect(rows.map(({ questionSummary }) => questionSummary)).toEqual([
    { text: 'Which region?', truncated: false },
    null,
  ]);
  expect(enabled(rows[0]!)).toContain('answer_question');
  expect(enabled(rows[1]!)).not.toContain('answer_question');
  expect(JSON.stringify(rows)).not.toContain('door code');
});

it('offers to approve a command only while the owner of the command permits it', async () => {
  await ask(await work(), {
    requesterKind: 'person',
    governedIntent: { operation: 'memory.forget' },
  });
  const approvable = async (checks: CommandIntentChecks) =>
    enabled((await list(OWNER, { checks }))[0]!).includes('grant_approval');
  const refusal = new OperationError('stale', 'The page changed.', 409);
  expect(await approvable({})).toBe(false);
  expect(await approvable({ 'memory.forget': async () => {} })).toBe(true);
  expect(await approvable({ 'memory.forget': () => Promise.reject(refusal) })).toBe(false);
  await expect(
    approvable({ 'memory.forget': () => Promise.reject(new Error('unavailable')) })
  ).rejects.toThrow('unavailable');
});

it('leaves out a request that has an outcome', async () => {
  const run = await work();
  const gate = await ask(run);
  const lineage = await readGateLineage(fixture.dataRoot, await target(), gate.requestId, {
    actorId: OWNER,
    actorAuthority: authority(OWNER),
  });
  const parentTurnRevision = lineage?.parentTurnRevision;
  expect(parentTurnRevision).toEqual(expect.any(Number));
  await withdrawGate(fixture.dataRoot, await target(), {
    pendingRequestId: gate.requestId,
    workspaceId: fixture.workspaceId,
    threadId: run.threadId,
    expectedUpdatedAt: gate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: parentTurnRevision!,
    actorId: OWNER,
    actorAuthority: authority(OWNER),
    requestId: allocateEntityId('cap'),
  });
  expect(await list(OWNER)).toEqual([]);
});

it('joins the rows of every owner by age and leaves out a Thread that the caller may not see', async () => {
  const shared = await work();
  const hidden = await work('private');
  const { requestId } = await ask(shared);
  const rowOf = (run: typeof shared, id: string): HumanAttentionRow => ({
    ...run,
    id,
    kind: 'approval',
    workspaceId: fixture.workspaceId,
    title: id,
    summary: id,
    severity: 'needs_input',
    createdAt: TIME,
    source: { type: 'approval', approvalRequestId: id, workspaceId: fixture.workspaceId, ...run },
    actions: [],
  });
  const other: AttentionSource = async () => [rowOf(hidden, 'hidden'), rowOf(shared, 'older')];
  expect((await list(OWNER, { other })).map(({ id }) => id)).toEqual([
    'hidden',
    'older',
    `approval:${requestId}`,
  ]);
  expect((await list(MEMBER, { other })).map(({ id }) => id)).toEqual(['older']);
});

it('keeps viewerStartedRun and viewerCausedHandoff null for Coordinator-dispatched Goal Task handoffs and other agent handoffs', async () => {
  const { dataRoot, workspaceId } = fixture;
  const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const owner = { kind: 'workspace' as const, workspaceId };

  async function startHandoffTurn(triggerActor: {
    readonly kind: 'agent';
    readonly id: string;
    readonly responsibleUserId: string;
  }) {
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    await createThread(history, {
      id: threadId,
      owner,
      name: 'Delegated Thread',
      preview: 'Delegated Thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: TIME,
      updatedAt: TIME,
    } as never);
    await createTurn(history, {
      turn: {
        id: turnId,
        owner,
        threadId,
        triggerActor,
        delegatedBy: [{ kind: 'user', id: OWNER }],
        triggerSource: { kind: 'handoff', summary: 'Task Worker handoff.' },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Delegated work',
      start: true,
    });
    return { threadId, turnId };
  }

  const coordinatorRun = await startHandoffTurn({
    kind: 'agent',
    id: 'goal-coordinator',
    responsibleUserId: OWNER,
  });
  const otherAgentRun = await startHandoffTurn({
    kind: 'agent',
    id: 'local-worker',
    responsibleUserId: OWNER,
  });
  const coordinatorGate = await ask(coordinatorRun);
  const otherAgentGate = await ask(otherAgentRun);

  const ownerRows = await list(OWNER);
  expect(
    ownerRows.find((row) => row.id === `approval:${coordinatorGate.requestId}`)?.origin
  ).toMatchObject({
    startedBy: { kind: 'agent', id: 'goal-coordinator', responsibleUserId: OWNER },
    viewerStartedRun: null,
    viewerCausedHandoff: null,
  });
  expect(
    ownerRows.find((row) => row.id === `approval:${otherAgentGate.requestId}`)?.origin
  ).toMatchObject({
    startedBy: { kind: 'agent', id: 'local-worker', responsibleUserId: OWNER },
    viewerStartedRun: null,
    viewerCausedHandoff: null,
  });

  const adminRows = await list(ADMINISTRATOR);
  expect(
    adminRows.find((row) => row.id === `approval:${coordinatorGate.requestId}`)?.origin
  ).toMatchObject({
    viewerStartedRun: null,
    viewerCausedHandoff: null,
  });
  expect(
    adminRows.find((row) => row.id === `approval:${otherAgentGate.requestId}`)?.origin
  ).toMatchObject({
    viewerStartedRun: null,
    viewerCausedHandoff: null,
  });
});

it('fails when one owner cannot answer, instead of showing a short list', async () => {
  const operations = createAttentionOperations(fixture.dataRoot, [
    async () => [],
    async () => {
      throw new Error('unavailable');
    },
  ]);
  const { workspaceId } = fixture;
  await expect(
    operations['attention.list']({ workspaceId }, { caller: CORE_CALLER } as never)
  ).rejects.toThrow('unavailable');
});
