import { createHash, randomUUID } from 'node:crypto';
import { type ThreadTimelineInput, ThreadTimelineResponseSchema } from '@openkit/app-api-schemas';
import { type ActorRef, allocateEntityId, type Item } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  applyAccessTokenLifecycleOffMain,
  disableCanonicalUserOffMain,
  identityStorageOps,
} from '../auth/identity-storage.js';
import { startCapabilityCallOffMain } from '../capability/gateway-storage.js';
import {
  finishCapabilityCall,
  recordUsage,
  startCapabilityCall,
  writeGatewayRouteLineage,
} from '../capability/usage-ledger.js';
import { withUploadedFile } from '../files/artifacts.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { recordPermissionDecisionOffMain } from '../policy/policy-storage.js';
import { AutomationStore } from '../runtime/automation-store.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { CoreDb } from '../storage/db.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { recordTurnInterruption } from '../turns/turn-commands.js';
import { createGate } from './gate.js';
import { pendingRequestAttention } from './history-attention.js';
import { readReadableCounts } from './readable-counts.js';
import { serverCallDecisionId, serverCallItemId } from './server-call-item.js';
import { openThread } from './thread-commands.js';
import { createThreadOperations } from './thread-operations.js';
import { mayReadItem, workspaceHistory } from './work-history.js';
import { createTurn, endTurn, recordTurn } from './work-history-writes.js';
import { importArtifact } from './workspace-artifacts.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const TIME = '2026-12-22T00:00:00.000Z';

let fixture: WorkspaceFixture;
let threadId: string;
let artifactsOpen: boolean;
let auditOpen: boolean;
let workspaceOpen: boolean;
let itemsOnTheirWay: string[];

const caller = (userId: string) => ({
  kind: 'user' as const,
  userId,
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
});
const as = (userId: string) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller(userId));
const core = () => workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);

beforeEach(async () => {
  fixture = await createWorkspaceFixture([OWNER, MEMBER]);
  artifactsOpen = true;
  auditOpen = true;
  workspaceOpen = true;
  itemsOnTheirWay = [];
  threadId = await startThread('workspace');
});
afterEach(() => fixture.close());

async function startThread(visibility: 'workspace' | 'private'): Promise<string> {
  const { id } = await openThread(as(OWNER), {
    actor: { kind: 'user', id: OWNER },
    userId: OWNER,
    authentication: null,
    visibility,
    name: 'A Thread',
    requestId: randomUUID(),
  });
  return id;
}

/** Runs the public operations as one person. */
function operationsOf(userId: string) {
  const authority = {
    isDeploymentAdministrator: false,
    policyPermits: true,
    policyVersionId: 'pol_v1',
  };
  const operations = createThreadOperations(fixture.dataRoot, {
    mayReadReference: (item) => mayReadItem(as(userId), item.id),
    attention: (request) =>
      pendingRequestAttention(
        fixture.dataRoot,
        request,
        { actorId: userId, actorAuthority: authority },
        async () => true
      ),
    mayRead: (_context, _workspaceId, operation) =>
      ({
        'artifact.read': artifactsOpen,
        'audit.read': auditOpen,
        'workspace.read': workspaceOpen,
      })[operation],
    itemsOnTheirWay: () => itemsOnTheirWay,
    configuredAgents: () => [{ id: 'writer', displayName: 'Ship Writer' }],
  });
  const context = {
    caller: caller(userId),
    actorRef: { kind: 'user', id: userId },
  } as unknown as AdmittedOperationContext;
  return { operations, context: context as never };
}

async function timeline(
  input: Omit<ThreadTimelineInput, 'workspaceId' | 'threadId'> & { threadId?: string } = {},
  userId = OWNER
) {
  const { operations, context } = operationsOf(userId);
  const response = await operations['thread.timeline'](
    { workspaceId: fixture.workspaceId, threadId, ...input },
    context
  );
  return ThreadTimelineResponseSchema.parse(response);
}

async function markRead(userId: string, itemIds: string[]) {
  const { operations, context } = operationsOf(userId);
  await operations['thread.mark-read'](
    { workspaceId: fixture.workspaceId, threadId, itemIds },
    context
  );
}

/** Builds an Item of one Turn; `fields` give its type and content. */
function item(turnId: string, fields: Record<string, unknown>): Item {
  return {
    id: allocateEntityId('it'),
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    threadId,
    turnId,
    status: 'completed',
    createdAt: TIME,
    completedAt: fields.status === 'in_progress' ? null : TIME,
    ...fields,
  } as unknown as Item;
}
const answer = (turnId: string, text: string) => item(turnId, { type: 'assistant-message', text });
const question = (turnId: string, text: string, userId = OWNER, extra = {}) =>
  item(turnId, { type: 'user-message', text, actor: { kind: 'user', id: userId }, ...extra });
const command = (turnId: string, exitCode: number, output = '') =>
  item(turnId, {
    type: 'command-execution',
    command: 'pnpm test',
    cwd: '/work',
    output,
    exitCode,
    durationMs: 1,
    ...(exitCode === 0 ? {} : { status: 'failed' }),
  });

async function startTurn(
  items: (turnId: string) => Item[] = () => [],
  run: { readonly triggerActor?: ActorRef; readonly agentId?: string } = {}
): Promise<string> {
  const turnId = allocateEntityId('tu');
  await createTurn(core(), {
    turn: {
      id: turnId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: { kind: 'user', id: OWNER },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
      ...run,
    },
    preview: 'Do it',
    start: true,
  });
  await recordTurn(core(), turnId, { items: items(turnId) });
  return turnId;
}

async function finishedTurn(items: (turnId: string) => Item[]): Promise<string> {
  const turnId = await startTurn(items);
  await endTurn(core(), turnId, { outcome: 'completed' });
  return turnId;
}

/**
 * Records one model call of a Turn: the route member of each attempt in order, and the tokens that
 * the last one reported, if it answered.
 */
async function modelCall(
  turnId: string,
  members: readonly string[],
  tokens?: { input: number; output: number }
): Promise<void> {
  const { dataRoot, workspaceId } = fixture;
  const workspaceDb = { scope: 'workspace' as const, dataRoot, workspaceId };
  const call = await startCapabilityCall({
    workspaceDb,
    workspaceId,
    authorityActor: { kind: 'user', id: OWNER },
    threadId,
    turnId,
    family: 'llm',
    operation: 'chat_completions',
    capabilityId: 'llm.chat_completions',
    providerRef: 'openai',
    serviceRef: 'llm-gateway',
    redactionClass: 'metadata-only',
    requestId: randomUUID(),
    summary: 'A model call.',
  });
  for (const [index, routeMemberId] of members.entries()) {
    const answered = tokens !== undefined && index === members.length - 1;
    await writeGatewayRouteLineage({
      workspaceDb,
      call,
      logicalModelId: 'core',
      entry: {
        kind: 'attempt',
        routeMemberId,
        providerProfileId: 'openai',
        providerModel: 'a-model',
        selectionReason: 'primary',
        attemptOrder: index,
        retryIndex: 0,
        outputBegan: answered,
        terminalResult: answered ? 'succeeded' : 'failed',
      },
    });
  }
  const records = Object.entries(tokens ?? {}).map(([kind, quantity]) => ({
    category: 'llm' as const,
    unit: 'tokens' as const,
    quantity,
    modelId: 'core',
    providerModel: 'a-model',
    providerRef: 'openai',
    source: `llm-gateway-adapter-reported:${kind}`,
  }));
  if (records.length) await recordUsage({ workspaceDb, call, records });
  await finishCapabilityCall({
    workspaceDb,
    callId: call.id,
    status: tokens ? 'succeeded' : 'failed',
  });
}

const ids = (items: readonly { id: string }[]) => items.map(({ id }) => id);

it('pages through the runs of a Thread in both directions without a gap or a repeat', async () => {
  const turns: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    turns.push(await finishedTurn((turnId) => [answer(turnId, `Answer ${index}`)]));
  }
  const last = await timeline({ limit: 2 });
  expect(ids(last.runs)).toEqual(turns.slice(3));
  expect(last.afterCursor).toBeNull();
  const middle = await timeline({ cursor: last.beforeCursor! });
  expect(ids(middle.runs)).toEqual(turns.slice(1, 3));
  const first = await timeline({ cursor: middle.beforeCursor! });
  expect(ids(first.runs)).toEqual(turns.slice(0, 1));
  expect(first.beforeCursor).toBeNull();
  expect(ids((await timeline({ cursor: first.afterCursor! })).runs)).toEqual(turns.slice(1, 3));

  const around = await timeline({ anchor: { kind: 'turn', turnId: turns[1]! }, limit: 3 });
  expect(around.anchor).toEqual({ turnId: turns[1] });
  expect(ids(around.runs)).toEqual(turns.slice(0, 3));
});

it('shows the answer, the plan and the numbers of a run, and pages through its steps', async () => {
  const output = 'line\n'.repeat(4000);
  const turnId = await startTurn((id) => [
    question(id, 'Please test'),
    item(id, {
      type: 'plan',
      status: 'in_progress',
      title: 'Plan',
      summary: null,
      steps: [
        { id: 's1', title: 'Test', status: 'in_progress' },
        { id: 's2', title: 'Fix', status: 'pending' },
      ],
    }),
    command(id, 1, output),
    command(id, 0),
    item(id, { type: 'file-change', path: 'a.ts', changeKind: 'modified' }),
  ]);
  const { runs } = await timeline();
  const plan = runs[0]!.plan!;
  expect(runs[0]).toMatchObject({ long: true, finalItemId: null, status: 'running' });
  await recordTurn(core(), turnId, {
    items: [
      { ...(plan.detail as { value: Item }).value, status: 'completed', completedAt: TIME } as Item,
      answer(turnId, 'All tests pass'),
    ],
  });
  await endTurn(core(), turnId, { outcome: 'completed' });

  const [run] = (await timeline()).runs;
  expect(run).toMatchObject({
    status: 'completed',
    long: false,
    statistics: {
      steps: 3,
      failedStepCount: 1,
      failedCommandCount: 1,
      filesChanged: 1,
      messages: 2,
      coverage: 'complete',
    },
    planSegments: { segments: [{ stepId: 's1', title: 'Test', steps: 3 }], coverage: 'complete' },
    interruptedBy: { visibility: 'available', actor: null },
  });
  expect(run!.narrative.map(({ type }) => type)).toEqual(['user-message', 'assistant-message']);
  expect(run!.finalItemId).toBe(run!.narrative[1]!.id);

  const page = await timeline({ view: 'items', turnId, placement: 'step', limit: 2 });
  expect(page.items).toHaveLength(2);
  const [failed, passed] = page.items;
  expect(failed!.detail).toMatchObject({
    kind: 'preview',
    side: 'tail',
    sizeBytes: output.length,
    truncated: true,
  });
  expect(failed!.argumentDigest).toBe(passed!.argumentDigest);
  const rest = await timeline({ cursor: page.afterCursor! });
  expect(rest.items.map(({ type }) => type)).toEqual(['file-change']);
  expect(rest.afterCursor).toBeNull();
  expect(ids((await timeline({ cursor: rest.beforeCursor! })).items)).toEqual(ids(page.items));
});

it('adds up what every call of a run used, and says when that is not all', async () => {
  const run = async (turnId: string, userId = OWNER) => {
    const { runs } = await timeline({}, userId);
    const { usage, fallback } = runs.find(({ id }) => id === turnId)!;
    return { usage, fallback };
  };
  const tokens = { input: 10, output: 5 };
  const used = (calls: number, coverage: 'complete' | 'partial') => ({
    coverage,
    measurements: [
      ['input', 10 * calls],
      ['output', 5 * calls],
    ].map(([kind, quantity]) => ({
      category: 'llm',
      unit: 'tokens',
      source: `llm-gateway-adapter-reported:${kind}`,
      quantity,
    })),
  });

  const turnId = await startTurn();
  expect(await run(turnId)).toEqual({ usage: null, fallback: null });
  for (let call = 0; call < 16; call += 1) await modelCall(turnId, ['first'], tokens);
  // A second attempt on the same route member is no fallback.
  await modelCall(turnId, ['first', 'first'], tokens);
  await modelCall(turnId, ['first', 'second'], tokens);
  expect(await run(turnId)).toEqual({
    usage: used(18, 'partial'),
    fallback: { callsWithFallback: 1, coverage: 'partial' },
  });
  // The run is over, but nobody knows what the first attempts of the last two calls used.
  await endTurn(core(), turnId, { outcome: 'completed' });
  expect(await run(turnId)).toEqual({
    usage: used(18, 'partial'),
    fallback: { callsWithFallback: 1, coverage: 'complete' },
  });

  const known = await startTurn();
  await modelCall(known, ['first'], tokens);
  await endTurn(core(), known, { outcome: 'completed' });
  expect(await run(known)).toEqual({
    usage: used(1, 'complete'),
    fallback: { callsWithFallback: 0, coverage: 'complete' },
  });

  // Nobody knows either what a call used that failed before the model answered.
  const failed = await startTurn();
  await modelCall(failed, ['first'], tokens);
  await modelCall(failed, ['first']);
  await endTurn(core(), failed, { outcome: 'completed' });
  expect(await run(failed)).toEqual({
    usage: used(1, 'partial'),
    fallback: { callsWithFallback: 0, coverage: 'complete' },
  });

  auditOpen = false;
  expect(await run(turnId, MEMBER)).toEqual({ usage: null, fallback: null });
});

it('says what Policy decided about a Tool call only when the record and the end of the call agree', async () => {
  const { dataRoot, workspaceId } = fixture;
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const calls = [
    { status: 'completed', result: 'allow', outcome: 'allowed' },
    { status: 'declined', result: 'deny', outcome: 'denied' },
    // Policy stopped it after its start, or the server failed. The call does not name which.
    { status: 'failed', result: 'allow', outcome: null },
    { status: 'declined', result: 'allow', outcome: null },
    { status: 'completed', result: 'deny', outcome: null },
    { status: 'completed', result: null, outcome: null },
  ] as const;
  const known = calls.map((call) => ({ ...call, callId: allocateEntityId('cap') }));
  for (const { callId, result } of known) {
    if (!result) continue;
    const decision = {
      decisionId: serverCallDecisionId(callId),
      action: 'tool.use',
      result,
      reasonCode: 'test',
      subjectSummary: {},
      resourceSummary: {},
      contextSummary: { capabilityCallId: callId },
      enforcementPoint: 'worker.tool-call',
      policyEngineVersion: 'test',
      policySnapshotId: 'pol_v1',
      now: TIME,
    };
    await recordPermissionDecisionOffMain(dataRoot, target, {
      ownerScope: 'workspace',
      workspaceId,
      decision,
    });
  }
  const turnId = await finishedTurn((turn) =>
    known.map(({ callId, status }) =>
      item(turn, {
        id: serverCallItemId(callId),
        causationId: callId,
        type: 'tool-call',
        server: 'team-tool',
        tool: 'echo',
        status,
        ...{ arguments: null, result: null, error: null, durationMs: 1 },
      })
    )
  );
  const shown = async () =>
    (await timeline({ view: 'items', turnId })).items.map(({ policy }) => policy ?? null);
  expect(await shown()).toEqual(
    known.map(({ callId, outcome }) =>
      outcome === null
        ? null
        : {
            outcome,
            permissionDecisionId: serverCallDecisionId(callId),
            capabilityCallId: callId,
          }
    )
  );
  auditOpen = false;
  expect(await shown()).toEqual(known.map(() => null));
});

it('shows a routine allow only for the completed team call with matching admission evidence and current Audit access', async () => {
  const { dataRoot, workspaceId } = fixture;
  const workspaceDb = { scope: 'workspace' as const, dataRoot, workspaceId };
  const turnId = await startTurn();
  const agentId = 'assistant';
  const authorityActor = { kind: 'agent' as const, id: agentId, responsibleUserId: OWNER };
  const snapshot = `sha256:${'a'.repeat(64)}`;
  const run = async (
    status: 'succeeded' | 'denied' | 'failed',
    point: string | null,
    actorId = agentId,
    decisionId?: string
  ) => {
    const callId = allocateEntityId('cap');
    const context = {
      workspaceId,
      threadId,
      turnId,
      agentId,
      authorityActor: { ...authorityActor, id: actorId },
      family: 'mcp' as const,
      operation: 'tools/call',
      capabilityId: 'mcp.team-tool.echo',
      serviceRef: 'team-tool',
      redactionClass: 'metadata-only' as const,
      requestId: randomUUID(),
    };
    await startCapabilityCallOffMain(workspaceDb, {
      callId,
      context,
      ...(decisionId
        ? {
            decision: {
              decisionId,
              action: 'tool.use',
              result: 'deny' as const,
              reasonCode: 'test',
              subjectSummary: {},
              resourceSummary: {},
              contextSummary: { capabilityCallId: callId },
              enforcementPoint: 'worker.tool-call',
              policyEngineVersion: 'test',
              policySnapshotId: snapshot,
              now: TIME,
            },
          }
        : {}),
      ...(point
        ? {
            admissionProof: {
              kind: 'baseline' as const,
              policySnapshotId: snapshot,
              enforcementPoint: point,
            },
          }
        : {}),
    });
    await finishCapabilityCall({ workspaceDb, callId, status });
    return callId;
  };
  const admitted = await run('succeeded', 'worker.tool-call');
  await run('succeeded', null);
  await run('succeeded', 'approval.respond');
  await run('succeeded', 'worker.tool-call', 'other');
  await run('failed', 'worker.tool-call');
  await run('denied', 'worker.tool-call');
  // The actual link wins even when it differs from the historical first-decision key.
  const decisionId = allocateEntityId('pd');
  const refused = await run('denied', null, agentId, decisionId);
  await endTurn(core(), turnId, { outcome: 'completed' });
  const shown = async () =>
    (await timeline({ view: 'items', turnId })).items.map(({ policy }) => policy ?? null);
  expect(await shown()).toEqual([
    { outcome: 'allowed', permissionDecisionId: null, capabilityCallId: admitted },
    null,
    null,
    null,
    null,
    null,
    { outcome: 'denied', permissionDecisionId: decisionId, capabilityCallId: refused },
  ]);
  auditOpen = false;
  expect(await shown()).toEqual(Array(7).fill(null));
});

it('stays inside its size limit when every run holds long texts', async () => {
  // Each text is past one preview. A full page of the stored texts is past the response.
  const questionText = 'Q'.repeat(6_000);
  const answerText = 'é"'.repeat(2_500);
  for (let index = 0; index < 31; index += 1) {
    await finishedTurn((id) => [question(id, questionText), answer(id, answerText)]);
  }
  const { runs } = await timeline();
  expect(runs).toHaveLength(31);
  expect(runs.every(({ finalItemId }) => finalItemId !== null)).toBe(true);
  const shown = JSON.stringify(runs);
  expect(shown).not.toContain(questionText);
  expect(shown).not.toContain(answerText);
  expect(
    runs.every((run) =>
      run.narrative.every((entry) => entry.detail.kind === 'preview' && entry.detail.truncated)
    )
  ).toBe(true);
}, 60_000);

it('tells a returning reader where they stopped, what is new and what they missed', async () => {
  const old = await finishedTurn((id) => [answer(id, 'First'), answer(id, 'Second')]);
  const [first, second] = (await timeline()).runs[0]!.narrative;
  expect((await timeline({}, MEMBER)).catchUpAnchor).toBeNull();
  await markRead(MEMBER, [second!.id]);
  await finishedTurn((id) => [
    question(id, 'Go on'),
    command(id, 1),
    item(id, { type: 'status', level: 'error', title: 'Network is down', summary: null }),
    answer(id, 'Third'),
  ]);

  const seen = await timeline({ anchor: { kind: 'catch-up' } }, MEMBER);
  expect(seen.catchUpAnchor).toEqual({ turnId: old, itemId: second!.id });
  expect(seen.anchor).toEqual(seen.catchUpAnchor);
  expect(seen.earlierUnread).toEqual({
    count: 1,
    capped: false,
    oldest: { turnId: old, itemId: first!.id },
  });
  expect(seen.digest.coverage).toBe('complete');
  expect(seen.digest.lines.map(({ kind, count }) => [kind, count])).toEqual([
    ['runs-finished', 1],
    ['problems', 2],
    ['new-messages', 2],
  ]);
  // The owner wrote the last question, so only the answer to it is new.
  const { digest } = await timeline();
  expect(digest.lines).toContainEqual(expect.objectContaining({ kind: 'new-messages', count: 1 }));
});

it('counts the plan steps that finished since the reader looked, not those before', async () => {
  const steps = (...status: string[]) =>
    status.map((value, index) => ({ id: `s${index}`, title: `Step ${index}`, status: value }));
  const plan = (id: string, value: unknown) =>
    item(id, { type: 'plan', status: 'in_progress', title: 'Plan', summary: null, steps: value });
  let stored!: Item;
  const turnId = await startTurn((id) => {
    stored = plan(id, steps('completed', 'in_progress', 'pending'));
    return [stored, question(id, 'I look now', MEMBER)];
  });
  await recordTurn(core(), turnId, {
    items: [{ ...stored, steps: steps('completed', 'completed', 'completed') } as Item],
  });
  expect((await timeline({}, MEMBER)).digest.lines).toEqual([
    { kind: 'plan-steps-finished', count: 2, anchor: { kind: 'item', itemId: stored.id } },
  ]);
});

it('finds a request by its identity and offers it only to the person who decides', async () => {
  const turnId = await startTurn();
  const requestId = allocateEntityId('ar');
  const requestItemId = allocateEntityId('it');
  // Birth writes revision 1 and the start writes the next one. The empty record that follows changes no Turn fact.
  const revision = 2;
  await createGate(
    fixture.dataRoot,
    await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' }),
    {
      requestId,
      workspaceId: fixture.workspaceId,
      threadId,
      raisingTurnId: turnId,
      requestItemId,
      kind: 'approval',
      requesterKind: 'worker',
      responsibleUserId: OWNER,
      expectedGeneration: 1,
      expectedTurnRevision: revision,
      policyVersionId: 'pol_v1',
      approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
    }
  );
  const byRequest = { kind: 'approval-request', approvalRequestId: requestId } as const;
  for (const reader of [OWNER, MEMBER]) {
    const { anchor, itemWindow } = await timeline({ anchor: byRequest }, reader);
    expect(anchor).toEqual({ turnId, itemId: requestItemId });
    expect(ids(itemWindow!.items)).toContain(requestItemId);
  }
  const rowId = `approval:${requestId}`;
  const line = { kind: 'needs-you', count: 1, anchor: { kind: 'attention', rowId } };
  const mine = await timeline({ anchor: { kind: 'attention', rowId } });
  expect(mine.anchor).toEqual({ turnId, itemId: requestItemId });
  expect(mine.digest.lines).toContainEqual(line);
  expect((await timeline({}, MEMBER)).digest.lines).not.toContainEqual(line);
  await expect(timeline({ anchor: { kind: 'attention', rowId } }, MEMBER)).rejects.toMatchObject({
    code: 'not_found',
  });
});

it('hides a reference whose Artifact the reader may not see, and says that something is hidden', async () => {
  const shared = threadId;
  const { artifactId } = await imported('Report');
  const turnId = await finishedTurn((id) => [
    answer(id, 'See the report'),
    item(id, {
      type: 'artifact-reference',
      artifactId,
      artifactVersion: 1,
      lastMutationRequestId: 'r',
      title: 'Report',
      summary: null,
    }),
  ]);
  const open = await timeline();
  expect(open.runs[0]!.narrative.map(({ type }) => type)).toContain('artifact-reference');
  const referenceId = open.runs[0]!.narrative.find(({ type }) => type === 'artifact-reference')!.id;

  artifactsOpen = false;
  const closed = await timeline();
  expect(closed.runs[0]!.narrative.map(({ type }) => type)).toEqual(['assistant-message']);
  expect(closed.restrictedReferences).toBe(true);
  expect(closed.runs[0]!.statistics).toMatchObject({ coverage: 'partial' });
  expect(JSON.stringify(closed)).not.toContain(artifactId);
  const items = await timeline({ view: 'items', turnId });
  expect(items.items).toHaveLength(1);
  expect(items.restrictedReferences).toBe(true);
  await expect(timeline({ anchor: { kind: 'item', itemId: referenceId } })).rejects.toMatchObject({
    code: 'not_found',
  });
  threadId = shared;
});

it('counts for a caller only what they may read', async () => {
  const { artifactId } = await imported('Report');
  await finishedTurn((id) => [
    answer(id, 'See the report'),
    item(id, {
      type: 'artifact-reference',
      artifactId,
      artifactVersion: 1,
      lastMutationRequestId: 'r',
      title: 'Report',
      summary: null,
    }),
  ]);
  threadId = await startThread('private');
  await finishedTurn((id) => [answer(id, 'Only for the owner')]);

  expect(await readReadableCounts(as(OWNER))).toEqual({
    threads: 2,
    turns: 2,
    items: 3,
    artifacts: 1,
  });
  expect(await readReadableCounts(as(MEMBER))).toEqual({
    threads: 1,
    turns: 1,
    items: 2,
    artifacts: 1,
  });
});

async function imported(bytes: string) {
  const { createHash } = await import('node:crypto');
  const { Readable } = await import('node:stream');
  const { FileStorageAdmission } = await import('../files/file-admission.js');
  const { dataRoot, workspaceId } = fixture;
  const contentDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const byteLength = Buffer.byteLength(bytes);
  return withUploadedFile(
    {
      dataRoot,
      workspaceId,
      admission: new FileStorageAdmission(dataRoot, () => 0n),
      source: Readable.from([Buffer.from(bytes)]),
      byteLength,
      contentDigest,
    },
    (payloadPath) =>
      importArtifact(as(OWNER), {
        actor: { kind: 'user', id: OWNER },
        requestId: randomUUID(),
        title: bytes,
        mediaType: 'text/plain',
        byteLength,
        contentDigest,
        payloadPath,
      })
  );
}

it('reports an instruction into a running Turn as delivered only when that was recorded', async () => {
  const steer = (id: string, requestId: string, extra: Record<string, unknown>) =>
    question(id, 'Faster', OWNER, { causationId: `task.steer:${requestId}`, ...extra });
  const recorded = (disposition: string, reason: string | null = null) => ({
    steerDisposition: {
      inputHash: `sha256:${'0'.repeat(64)}`,
      disposition,
      reason,
      operationId: 'op',
      executionId: 'ex',
    },
  });
  await startTurn((id) => [
    steer(id, 'r1', { status: 'in_progress', completedAt: null }),
    steer(id, 'r2', recorded('accepted')),
    steer(id, 'r3', recorded('refused', 'busy')),
    steer(id, 'r4', {}),
    question(id, 'Ordinary'),
  ]);
  itemsOnTheirWay = [(await timeline()).runs[0]!.narrative[0]!.id];
  const { runs } = await timeline();
  expect(runs[0]!.narrative.map(({ steer }) => steer)).toEqual([
    { requestId: 'r1', state: 'sending', reason: null },
    { requestId: 'r2', state: 'accepted', reason: null },
    { requestId: 'r3', state: 'not-delivered', reason: 'busy' },
    { requestId: 'r4', state: 'unknown', reason: null },
    null,
  ]);
  // Nobody waits for the open one any more, and nothing tells whether it arrived.
  itemsOnTheirWay = [];
  expect((await timeline()).runs[0]!.narrative[0]!.steer).toMatchObject({ state: 'unknown' });
});

it('answers for a Thread, a run or an Item that the reader may not see as if it did not exist', async () => {
  const shared = threadId;
  threadId = await startThread('private');
  const hidden = await finishedTurn((id) => [answer(id, 'Secret')]);
  const secret = (await timeline()).runs[0]!.narrative[0]!.id;
  const missing = { code: 'not_found', status: 404 };
  await expect(timeline({}, MEMBER)).rejects.toMatchObject(missing);
  const { afterCursor, beforeCursor } = await timeline({ view: 'items', turnId: hidden, limit: 1 });
  expect([afterCursor, beforeCursor]).toEqual([null, null]);
  threadId = shared;
  await finishedTurn((id) => [answer(id, 'Open')]);
  await finishedTurn((id) => [answer(id, 'Open again')]);
  for (const input of [
    { anchor: { kind: 'item', itemId: secret } },
    { anchor: { kind: 'turn', turnId: hidden } },
    { view: 'items', turnId: hidden },
  ] as const) {
    await expect(timeline(input, MEMBER)).rejects.toMatchObject(missing);
  }
  const { beforeCursor: cursor } = await timeline({ limit: 1 });
  await expect(
    timeline({ cursor: cursor!, threadId: await startThread('workspace') })
  ).rejects.toMatchObject({ status: 400 });
  await expect(timeline({ cursor: 'nonsense' })).rejects.toMatchObject({ status: 400 });
});

/** The names of one answer by who they belong to. An actor that is listed twice fails here. */
function namesOf({ participants }: Awaited<ReturnType<typeof timeline>>) {
  const names = (participants ?? []).map(
    ({ kind, id, displayName }) => [`${kind}:${id}`, displayName] as const
  );
  expect(new Set(names.map(([actor]) => actor)).size).toBe(names.length);
  return Object.fromEntries(names);
}
const tokenOf = (responsibleUserId: string | null) =>
  ({ kind: 'integration', id: allocateEntityId('tok'), responsibleUserId }) as const;
const goalEntry = (turnId: string, author: ActorRef, body: string) =>
  item(turnId, {
    type: 'status',
    level: 'info',
    title: 'Decision',
    summary: null,
    goalEntry: {
      kind: 'decision',
      author,
      goalId: 'goal_1',
      cardId: null,
      cardRevision: null,
      scope: 'goal',
      body,
      rationale: 'It is safer.',
      replacesItemId: null,
    },
  });

it('names who started each run and its Agent, on a page of earlier runs too, and never by a token ID', async () => {
  const [mine, hers, nobodys] = [tokenOf(OWNER), tokenOf(MEMBER), tokenOf(null)];
  for (const [triggerActor, agentId] of [
    [mine, 'writer'],
    [hers, 'goal-coordinator'],
    [nobodys, 'goal-coordinator'],
    [{ kind: 'user', id: MEMBER }, 'goal-coordinator'],
  ] as const) {
    const turnId = await startTurn(undefined, { triggerActor, agentId });
    await endTurn(core(), turnId, { outcome: 'completed' });
  }
  const last = await timeline({ limit: 2 }, MEMBER);
  expect(namesOf(last)).toEqual({
    [`integration:${nobodys.id}`]: 'Outside agent',
    [`user:${MEMBER}`]: 'Fixture User 2',
    'agent:goal-coordinator': 'Coordinator',
  });
  const earlier = await timeline({ cursor: last.beforeCursor! }, MEMBER);
  expect(namesOf(earlier)).toEqual({
    [`integration:${mine.id}`]: "Fixture User 1's agent",
    'agent:writer': 'Ship Writer',
    [`integration:${hers.id}`]: "Fixture User 2's agent",
    'agent:goal-coordinator': 'Coordinator',
  });
});

it('tells a person from the agent of that person, also when the name is as long as it may be', async () => {
  const { dataRoot } = fixture;
  await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    identityStorageOps.betterAuthWrite,
    {
      kind: 'profile-update',
      userId: MEMBER,
      displayName: 'x'.repeat(256),
      updatedAt: new Date(),
    }
  );
  const agent = tokenOf(MEMBER);
  for (const triggerActor of [agent, { kind: 'user', id: MEMBER } as const])
    await endTurn(core(), await startTurn(undefined, { triggerActor }), { outcome: 'completed' });
  const names = namesOf(await timeline());
  expect(names[`user:${MEMBER}`]).toMatch(/^x+$/);
  expect(names[`integration:${agent.id}`]).toMatch(/^x+'s agent$/);
});

it('gives a person whose account is disabled or unknown a word, and the agent of that person too', async () => {
  const [disabled, unknown] = [tokenOf(MEMBER), allocateEntityId('usr')];
  await startTurn((id) => [question(id, 'Mine', MEMBER), question(id, 'Imported', unknown)], {
    triggerActor: disabled,
  });
  await disableCanonicalUserOffMain(fixture.dataRoot, {
    actor: { kind: 'local', userId: OWNER },
    targetUserId: MEMBER,
    requestId: randomUUID(),
  });
  expect(namesOf(await timeline())).toEqual({
    [`integration:${disabled.id}`]: "Former member's agent",
    [`user:${MEMBER}`]: 'Former member',
    [`user:${unknown}`]: 'Former member',
  });
});

it('names nobody else to a person who may read the Thread but not its Workspace', async () => {
  workspaceOpen = false;
  const token = tokenOf(OWNER);
  await startTurn((id) => [question(id, 'Mine', OWNER), question(id, 'Yours', MEMBER)], {
    triggerActor: token,
    agentId: 'writer',
  });
  expect(namesOf(await timeline({}, MEMBER))).toEqual({
    [`integration:${token.id}`]: "Member's agent",
    'agent:writer': 'writer',
    [`user:${OWNER}`]: 'Member',
    [`user:${MEMBER}`]: 'Fixture User 2',
  });
});

it('names who decided in the run of another person, and who stopped one only from the audit', async () => {
  const turnId = await startTurn((id) => [
    item(id, {
      type: 'approval-decision',
      actor: { kind: 'user', id: MEMBER },
      causationId: 'request_1',
      approvalRequestId: 'approval_1',
      decision: 'granted',
      decidedAt: TIME,
    }),
  ]);
  const starter = { [`user:${OWNER}`]: 'Fixture User 1' };
  const both = { ...starter, [`user:${MEMBER}`]: 'Fixture User 2' };
  expect(namesOf(await timeline())).toEqual(both);
  await endTurn(core(), turnId, { outcome: 'completed' });

  const stopped = await startTurn();
  await recordTurnInterruption(as(MEMBER), {
    actor: { kind: 'user', id: MEMBER },
    authentication: null,
    requestId: randomUUID(),
    threadId,
    turnId: stopped,
  });
  await endTurn(core(), stopped, { outcome: 'interrupted' });
  const page = { limit: 1 };
  expect(namesOf(await timeline(page))).toEqual(both);
  auditOpen = false;
  expect(namesOf(await timeline(page))).toEqual(starter);
});

it('names who wrote a Goal entry or changed the board, also when the answer shows no run', async () => {
  const author = { kind: 'user', id: MEMBER } as const;
  const turnId = await startTurn((id) => [
    goalEntry(id, author, 'Local walks only'),
    item(id, {
      type: 'status',
      level: 'info',
      title: 'Goal board change',
      summary: 'One card',
      goalBoardChange: {
        goalId: 'goal_1',
        intentRevision: 1,
        changeRevision: 1,
        summary: 'One card',
        actorId: MEMBER,
        operations: [{ op: 'card.archive', cardId: 'card_1', expectedRevision: 1 }],
        affectedCardRevisions: [],
        assignedCardIds: {},
      },
    }),
    goalEntry(id, author, 'long '.repeat(2000)),
  ]);
  const colleague = { [`user:${MEMBER}`]: 'Fixture User 2' };
  const names = [];
  let page = await timeline({ view: 'items', turnId, limit: 1 });
  for (;;) {
    names.push([page.items[0]!.detail.kind, namesOf(page)]);
    if (!page.afterCursor) break;
    page = await timeline({ cursor: page.afterCursor });
  }
  // A preview leaves the author out, so the list must not add one.
  expect(names).toEqual([
    ['complete', colleague],
    ['complete', colleague],
    ['preview', {}],
  ]);
});

it('names an automation while its schedule belongs to this Thread', async () => {
  const schedules = new AutomationStore({ dataRoot: fixture.dataRoot } as CoreDb);
  const { workspaceId } = fixture;
  const auth = { caller: caller(OWNER) };
  const { id, revision } = await schedules.createAutomation(auth, {
    workspaceId,
    name: 'Morning brief',
    threadId,
    intervalSeconds: 300,
    prompt: 'Summarize.',
  });
  const actor = { kind: 'automation', id, responsibleUserId: OWNER } as const;
  const turnId = await startTurn((turn) => [question(turn, 'Summarize.', OWNER, { actor })]);
  const shown = async () =>
    namesOf(await timeline({ view: 'items', turnId }, MEMBER))[`automation:${id}`];
  expect(await shown()).toBe('Morning brief');
  workspaceOpen = false;
  expect(await shown()).toBe('Automation');
  workspaceOpen = true;
  await schedules.updateAutomation(auth, workspaceId, id, {
    expectedRevision: revision,
    threadId: await startThread('private'),
  });
  expect(await shown()).toBe('Automation');
});

it('names every writer of a full page within the limit of the answer', async () => {
  const writers = Array.from({ length: 50 }, () => tokenOf(OWNER));
  const long = 'x'.repeat(3_500);
  const turnId = await startTurn((id) =>
    writers.map((actor) => question(id, long, OWNER, { actor }))
  );
  const page = await timeline({ view: 'items', turnId });
  expect(page.items).toHaveLength(50);
  expect(new Set(Object.keys(namesOf(page)))).toEqual(
    new Set(writers.map(({ id }) => `integration:${id}`))
  );
  const { runs, ...rest } = await timeline();
  const shown = runs[0]!.narrative.map(({ actor }) => `${actor!.kind}:${actor!.id}`);
  expect(shown.length).toBeGreaterThan(0);
  expect(new Set(Object.keys(namesOf({ runs, ...rest })))).toEqual(
    new Set([`user:${OWNER}`, ...shown])
  );
});

it('shows a consented client name in brackets after the person, hides it from non-Workspace readers, and bounds long names', async () => {
  const { workspaceId, dataRoot } = fixture;
  const issueNamed = async (
    ownerUserId: string,
    clientName: string | null
  ): Promise<{ kind: 'integration'; id: string; responsibleUserId: string }> => {
    const tokenId = allocateEntityId('tok');
    const tokenHash = `sha256:${createHash('sha256').update(tokenId).digest('hex')}`;
    const issued = await applyAccessTokenLifecycleOffMain(dataRoot, {
      kind: 'issue',
      actor: { kind: 'local', userId: OWNER },
      ownerUserId,
      scope: 'workspace',
      workspaceIds: [workspaceId],
      expiresAt: '2099-01-01T00:00:00.000Z',
      forMcpClient: true,
      ...(clientName ? { clientName } : {}),
      token: { tokenId, tokenHash },
    } as Parameters<typeof applyAccessTokenLifecycleOffMain>[1]);
    expect(issued.kind).toBe('issue');
    return { kind: 'integration', id: tokenId, responsibleUserId: ownerUserId };
  };

  const claude = await issueNamed(MEMBER, 'Claude Code');
  const cjkClientA = `${'名'.repeat(32)}A`;
  const cjkClientB = `${'名'.repeat(32)}B`;
  const asciiClientA = `${'X'.repeat(95)}A`;
  const asciiClientB = `${'X'.repeat(95)}B`;
  const overBudgetClient = '名'.repeat(120);
  const fittingCjkA = await issueNamed(MEMBER, cjkClientA);
  const fittingCjkB = await issueNamed(MEMBER, cjkClientB);
  const fittingAsciiA = await issueNamed(MEMBER, asciiClientA);
  const fittingAsciiB = await issueNamed(MEMBER, asciiClientB);
  const longClient = await issueNamed(MEMBER, overBudgetClient);
  const unnamed = await issueNamed(MEMBER, null);
  const unowned = { kind: 'integration' as const, id: claude.id, responsibleUserId: null };

  const turnId = await startTurn((id) => [
    question(id, 'From Claude Code', MEMBER, { actor: claude }),
    question(id, 'From fitting CJK A', MEMBER, { actor: fittingCjkA }),
    question(id, 'From fitting CJK B', MEMBER, { actor: fittingCjkB }),
    question(id, 'From fitting ASCII A', MEMBER, { actor: fittingAsciiA }),
    question(id, 'From fitting ASCII B', MEMBER, { actor: fittingAsciiB }),
    question(id, 'From over-budget client', MEMBER, { actor: longClient }),
    question(id, 'From manual token', MEMBER, { actor: unnamed }),
  ]);

  const ownerNames = namesOf(await timeline({ view: 'items', turnId }, OWNER));
  expect(ownerNames[`integration:${claude.id}`]).toBe("Fixture User 2's agent (Claude Code)");
  expect(ownerNames[`integration:${unnamed.id}`]).toBe("Fixture User 2's agent");
  expect(ownerNames[`integration:${fittingCjkA.id}`]).toBe(
    `Fixture User 2's agent (${cjkClientA})`
  );
  expect(ownerNames[`integration:${fittingCjkB.id}`]).toBe(
    `Fixture User 2's agent (${cjkClientB})`
  );
  expect(ownerNames[`integration:${fittingAsciiA.id}`]).toBe(
    `Fixture User 2's agent (${asciiClientA})`
  );
  expect(ownerNames[`integration:${fittingAsciiB.id}`]).toBe(
    `Fixture User 2's agent (${asciiClientB})`
  );
  const longLabel = ownerNames[`integration:${longClient.id}`]!;
  expect(Buffer.byteLength(JSON.stringify(longLabel))).toBeLessThanOrEqual(256);
  expect(longLabel).toMatch(/^Fixture User 2's agent \(名+\)$/);

  // A reader outside the Workspace learns neither another person's name nor their client's name.
  workspaceOpen = false;
  const outsiderNames = namesOf(await timeline({ view: 'items', turnId }, OWNER));
  expect(outsiderNames[`integration:${claude.id}`]).toBe("Member's agent");
  const selfNames = namesOf(await timeline({ view: 'items', turnId }, MEMBER));
  expect(selfNames[`integration:${claude.id}`]).toBe("Fixture User 2's agent (Claude Code)");
  workspaceOpen = true;

  // Without a responsible person, the client name never stands alone.
  await endTurn(core(), turnId, { outcome: 'completed' });
  const unownedTurnId = await startTurn((id) => [
    question(id, 'Unowned integration', MEMBER, { actor: unowned }),
  ]);
  const unownedNames = namesOf(await timeline({ view: 'items', turnId: unownedTurnId }, OWNER));
  expect(unownedNames[`integration:${unowned.id}`]).toBe('Outside agent');
});
