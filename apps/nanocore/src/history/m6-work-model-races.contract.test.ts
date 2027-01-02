import { randomUUID } from 'node:crypto';
import { THREAD_TIMELINE_LIMITS, THREAD_TIMELINE_PLACEMENT } from '@openkit/app-api-schemas';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { OPENKIT_GENERATIVE_MCP_ID } from '../runtime/built-in-tool-servers.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  CORE_CALLER,
  EMPTY_CLOSED_THREADS,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { projectProductTurn } from '../turns/turn-error-presentation.js';
import { handoffIds } from './assistant-handoff.js';
import { startHandoffTask } from './assistant-handoffs.js';
import { createGate, expireGate, getGate, readGateLineage, respondGate } from './gate.js';
import { deliverOutcomes, deliverWaitingOutcomes } from './gate-delivery.js';
import { threadDashboardOperations } from './thread-dashboard-read.js';
import {
  getThread,
  getTurn,
  getTurnEvents,
  listThreadTurnMetadata,
  workspaceHistory,
} from './work-history.js';
import {
  cancelTurn,
  createThread,
  createTurn,
  endTurn,
  recordTurn,
} from './work-history-writes.js';

const TIME = '2026-12-27T18:10:00.000Z';
const MEMBER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
const OTHER_MEMBER = { ...MEMBER, userId: 'usr_00000000-0000-7000-8000-000000000002' };

let fixture: WorkspaceFixture;
let owner: { readonly kind: 'workspace'; readonly workspaceId: string };

beforeEach(async () => {
  fixture = await createWorkspaceFixture([MEMBER.userId, OTHER_MEMBER.userId]);
  owner = { kind: 'workspace', workspaceId: fixture.workspaceId };
});

afterEach(() => fixture.close());

const as = (caller: StorageCaller) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

async function createConversationThread(
  caller: StorageCaller = MEMBER,
  visibility: 'workspace' | 'private' = 'workspace'
) {
  return createThread(as(caller), {
    id: allocateEntityId('th'),
    owner,
    name: 'Origin conversation',
    preview: 'Origin conversation',
    status: 'active',
    entryPath: 'conversation',
    visibility,
    ...(visibility === 'private' && caller.kind === 'user'
      ? { privateOwnerUserId: caller.userId }
      : {}),
    createdAt: TIME,
    updatedAt: TIME,
  } as never);
}

it('A-WRK-20, A-PRT-103..105: gives every accepted handoff Task one immutable child link, keeps running Tasks untouched on replay, and refuses conflicting replay', async () => {
  const parent = await createConversationThread(MEMBER, 'workspace');
  const requestId = randomUUID();
  const { taskThreadId, taskTurnId } = handoffIds(requestId);
  const baseInput = {
    requestId,
    actor: { kind: 'user' as const, id: MEMBER.userId },
    authentication: null,
    parentThreadId: parent.id,
    facts: {
      text: 'Summarize Q4 revenue trends.',
      agentId: 'codex-worker',
      agentProfileId: null,
      configVersion: 1,
      captureCoverage: { scope: 'server' as const, value: 'on' as const },
    },
  };

  await startHandoffTask(as(MEMBER), baseInput);

  // Move the accepted child Task Turn to Running so replay tests an active running child.
  await recordTurn(as(CORE_CALLER), taskTurnId, { start: true });
  const running = await getTurn(as(MEMBER), taskTurnId);
  // [C-T1]
  expect(running.status).toBe('running');
  expect((await getThread(as(MEMBER), taskThreadId)).parentThreadId).toBe(parent.id);

  // Exact replay preserves the same child Thread and leaves the running Turn undisturbed.
  await startHandoffTask(as(MEMBER), baseInput);
  expect((await getTurn(as(MEMBER), taskTurnId)).status).toBe('running');
  expect(await listThreadTurnMetadata(as(MEMBER), taskThreadId)).toHaveLength(1);

  // Conflicting replay with different text, agent, or parent refuses with idempotency_key_conflict.
  for (const conflict of [
    { ...baseInput, facts: { ...baseInput.facts, text: 'Different objective.' } },
    { ...baseInput, facts: { ...baseInput.facts, agentId: 'other-worker' } },
    { ...baseInput, parentThreadId: null },
  ]) {
    await expect(startHandoffTask(as(MEMBER), conflict)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
  }

  // Original running Task and its input remain unchanged after every refused conflict.
  const after = await getTurn(as(MEMBER), taskTurnId);
  expect(after.status).toBe('running');
  expect(after.agentId).toBe('codex-worker');
  expect(after.items[0]).toMatchObject({
    type: 'user-message',
    text: 'Summarize Q4 revenue trends.',
  });
});

it('A-PRT-55..61: races approval answer, expiry, and cancellation on a blocking Gate so exactly one transition wins', async () => {
  const thread = await createConversationThread();
  const turn = await createTurn(as(MEMBER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: { kind: 'user', id: MEMBER.userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Run gated step',
    start: true,
  });
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const gateId = allocateEntityId('ar');
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const gate = await createGate(fixture.dataRoot, target, {
    requestId: gateId,
    workspaceId: fixture.workspaceId,
    threadId: thread.id,
    raisingTurnId: turn.id,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: MEMBER.userId,
    expectedGeneration: 1,
    expectedTurnRevision: 2,
    expiresAt,
    approval: { kind: 'permission', title: 'Approve step', description: 'Continue execution.' },
  });

  // Race grant (T5 Waiting->Queued), cancel (T7 Waiting->Cancelled), and expire (T6 Waiting->Failed).
  const results = await Promise.allSettled([
    respondGate(fixture.dataRoot, target, {
      approvalRequestId: gateId,
      workspaceId: fixture.workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      decision: 'granted',
      actorId: MEMBER.userId,
      actorAuthority: {
        isDeploymentAdministrator: false,
        policyPermits: true,
        policyVersionId: 'pol_v1',
      },
      requestId: randomUUID(),
      expectedUpdatedAt: gate.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: 3,
      now: new Date(Date.now() + 10_000).toISOString(),
    }),
    cancelTurn(as(MEMBER), turn.id, { outcome: 'cancelled' }),
    expireGate(fixture.dataRoot, target, {
      pendingRequestId: gateId,
      workspaceId: fixture.workspaceId,
      threadId: thread.id,
      expectedUpdatedAt: gate.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: 3,
      now: new Date(Date.now() + 90_000).toISOString(),
    }),
  ]);

  const finalGate = await getGate(fixture.dataRoot, target, gateId, {
    actorId: MEMBER.userId,
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'pol_v1',
    },
  });
  const finalTurn = await getTurn(as(MEMBER), turn.id);

  // At least one writer succeeded, and the Gate and Turn agree on one coherent outcome.
  expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
  expect(finalGate).not.toBeNull();
  if (!finalGate) throw new Error('Expected persisted gate.');
  if (finalGate.state === 'resolved') {
    expect(finalGate.resolution).toBe('granted');
    expect(['pending', 'cancelled']).toContain(finalTurn.status);
  } else {
    expect(finalGate.state).toBe('ended');
    expect(['cancelled', 'failed']).toContain(finalTurn.status);
  }
});

it('A-PRT-30, A-PRT-32, A-PRT-41, A-WRK-21: races cancel and final on a running Turn with open effect, refuses busy follow-up, and preserves history across retry and outcome recovery', async () => {
  const thread = await createConversationThread();
  const firstTurn = await createTurn(as(MEMBER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: { kind: 'user', id: MEMBER.userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'First attempt',
    start: true,
  });

  // Follow-up without delivery contract refuses with thread_busy and makes zero extra writes (#643, A-PRT-30).
  const snapshotHistory = async () => ({
    thread: await getThread(as(MEMBER), thread.id),
    turns: await listThreadTurnMetadata(as(MEMBER), thread.id),
    events: await getTurnEvents(as(MEMBER), firstTurn.id),
  });
  const beforeBusy = await snapshotHistory();
  await expect(
    createTurn(as(MEMBER), {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: thread.id,
        triggerActor: { kind: 'user', id: MEMBER.userId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Concurrent follow-up',
      start: false,
    })
  ).rejects.toMatchObject({ code: 'thread_busy' });
  expect(await snapshotHistory()).toEqual(beforeBusy);

  // Open effectful tool call puts cancel into Cancelling (T12) so late completion preserves interrupted (T13).
  const openCall: Item = {
    id: allocateEntityId('it'),
    owner,
    threadId: thread.id,
    turnId: firstTurn.id,
    type: 'tool-call',
    status: 'in_progress',
    tool: 'deploy',
    server: 'team-mcp',
    arguments: { target: 'staging' },
    result: null,
    error: null,
    durationMs: null,
    createdAt: TIME,
    completedAt: null,
  } as Item;
  await recordTurn(as(CORE_CALLER), firstTurn.id, { items: [openCall] });

  const cancelling = await cancelTurn(as(MEMBER), firstTurn.id, { outcome: 'interrupted' });
  expect(cancelling.status).toBe('running');
  await endTurn(as(CORE_CALLER), firstTurn.id, {
    outcome: 'completed',
    items: [{ ...openCall, status: 'completed', result: 'ok', completedAt: TIME } as Item],
  });
  // [C-T13]
  expect((await getTurn(as(MEMBER), firstTurn.id)).status).toBe('interrupted');

  // Retry starts a new Turn preserving the prior terminal Turn and raises a non-blocking person Gate.
  const retryTurn = await createTurn(as(MEMBER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: { kind: 'user', id: MEMBER.userId },
      triggerSource: { kind: 'retry', summary: 'Retry after interruption.' },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Retry attempt',
    start: true,
  });
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const gateId = allocateEntityId('ar');
  const nonBlocking = await createGate(fixture.dataRoot, target, {
    requestId: gateId,
    workspaceId: fixture.workspaceId,
    threadId: thread.id,
    raisingTurnId: retryTurn.id,
    requestItemId: allocateEntityId('it'),
    kind: 'user-input',
    requesterKind: 'person',
    responsibleUserId: MEMBER.userId,
    expectedGeneration: 1,
    expectedTurnRevision: 2,
    blocking: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    questions: [
      {
        id: 'q1',
        header: 'Release',
        question: 'Confirm release?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ],
  });
  await endTurn(as(CORE_CALLER), retryTurn.id, { outcome: 'completed' });

  // Non-blocking Gate survives normal Turn completion (A-PRT-72), and restart delivery shows its ending once (A-PRT-68/69).
  const lineage = await readGateLineage(fixture.dataRoot, target, gateId, {
    actorId: MEMBER.userId,
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'pol_v1',
    },
  });
  expect(lineage?.parentTurnRevision).not.toBeNull();
  await expireGate(fixture.dataRoot, target, {
    pendingRequestId: gateId,
    workspaceId: fixture.workspaceId,
    threadId: thread.id,
    expectedUpdatedAt: nonBlocking.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: lineage!.parentTurnRevision!,
    now: new Date(Date.now() + 90_000).toISOString(),
  });
  await shutdownCoreStorageClient(fixture.dataRoot);
  await deliverWaitingOutcomes(fixture.dataRoot, fixture.workspaceId);
  await deliverOutcomes(fixture.dataRoot, fixture.workspaceId, thread.id);

  const turns = await listThreadTurnMetadata(as(MEMBER), thread.id);
  expect(turns.map((t) => t.status)).toEqual(['interrupted', 'completed', 'completed']);
  const outcomeTurn = await getTurn(as(MEMBER), turns[2]!.id);
  expect(outcomeTurn.items.some((i) => i.type === 'status')).toBe(true);
});

it('#1017: a structured request without a verified Context Package stays verbatim', async () => {
  const parent = await createConversationThread();
  const requestId = randomUUID();
  const { taskThreadId, taskTurnId } = handoffIds(requestId);
  const text = serializeStructuredWorkerDelegationRequest(
    createStructuredWorkerDelegationRequest({
      objective: 'Generate weekly board digest from the accepted artifacts.',
      acceptanceCriteria: ['The digest identifies its sources.'],
      contextRefs: [{ kind: 'workspace', id: fixture.workspaceId }],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens: 12_000, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Compare the digest with the board.' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Check sources.' },
      escalationConditions: [],
      reviewContext: null,
    })
  );
  await startHandoffTask(as(MEMBER), {
    requestId,
    actor: { kind: 'user', id: MEMBER.userId },
    authentication: null,
    parentThreadId: parent.id,
    facts: {
      text,
      agentId: 'codex-worker',
      agentProfileId: null,
      configVersion: 1,
      captureCoverage: { scope: 'server', value: 'on' },
    },
  });
  const original = (await getTurn(as(MEMBER), taskTurnId)).items[0]!;
  expect(original).toMatchObject({ threadId: taskThreadId, type: 'user-message', text });
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'read' });
  const stored = await getCoreStorageClient(fixture.dataRoot).read(
    target,
    threadDashboardOperations.ops.read,
    {
      owner,
      caller: MEMBER,
      threadId: taskThreadId,
      shape: { placement: THREAD_TIMELINE_PLACEMENT, limits: THREAD_TIMELINE_LIMITS },
      actorNames: { agents: [], seesWorkspace: true },
    }
  );
  expect.soft(stored.taskInputCandidates).toEqual([]);
  expect((await getTurn(as(MEMBER), taskTurnId)).items[0]).toEqual(original);
});

it('#1017 & #900: omits unverified input from taskInputs and preserves closed provider failure cause across restart', async () => {
  const thread = await createConversationThread(MEMBER, 'private');
  const turn = await createTurn(as(MEMBER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: { kind: 'user', id: MEMBER.userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Generate weekly board digest',
    start: true,
  });
  const promptItem: Item = {
    id: allocateEntityId('it'),
    owner,
    threadId: thread.id,
    turnId: turn.id,
    type: 'user-message',
    status: 'completed',
    actor: { kind: 'user', id: MEMBER.userId },
    text: 'Generate weekly board digest from the accepted artifacts.',
    createdAt: TIME,
    completedAt: TIME,
  } as Item;
  await recordTurn(as(CORE_CALLER), turn.id, { items: [promptItem] });
  await endTurn(as(CORE_CALLER), turn.id, {
    outcome: 'failed',
    error: {
      code: 'gateway_provider_quota_exhausted',
      message:
        'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
    },
  });

  // A user message alone does not establish the initiating request of a Worker.
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'read' });
  const client = getCoreStorageClient(fixture.dataRoot);
  const shape = { placement: THREAD_TIMELINE_PLACEMENT, limits: THREAD_TIMELINE_LIMITS };
  const actorNames = { agents: [], seesWorkspace: true };
  const stored = await client.read(target, threadDashboardOperations.ops.read, {
    owner,
    caller: MEMBER,
    threadId: thread.id,
    shape,
    actorNames,
  });
  expect.soft(stored.taskInputCandidates).toEqual([]);
  expect((await getTurn(as(MEMBER), turn.id)).items).toContainEqual(
    expect.objectContaining({
      id: promptItem.id,
      threadId: thread.id,
      type: 'user-message',
      text: 'Generate weekly board digest from the accepted artifacts.',
    })
  );
  await expect(
    client.read(target, threadDashboardOperations.ops.read, {
      owner,
      caller: OTHER_MEMBER,
      threadId: thread.id,
      shape,
      actorNames,
    })
  ).rejects.toMatchObject({ code: 'not_found' });

  // Restart the storage worker before reading back closed provider failure causes (#900).
  await shutdownCoreStorageClient(fixture.dataRoot);

  const readBack = await getTurn(as(MEMBER), turn.id);
  const projected = projectProductTurn({ ...readBack, items: [] });
  expect(projected.error).toMatchObject({
    code: 'gateway_provider_quota_exhausted',
    presentation: {
      class: 'needs-you',
      summary:
        'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
    },
  });

  // Also prove rate-limit and general provider refusal codes stay closed and identical through restart.
  for (const code of ['gateway_provider_rate_limited', 'gateway_provider_refused'] as const) {
    const t = await createConversationThread(MEMBER, 'workspace');
    const failedTurn = await createTurn(as(MEMBER), {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: t.id,
        triggerActor: { kind: 'user', id: MEMBER.userId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: `Refusal ${code}`,
      start: true,
    });
    await endTurn(as(CORE_CALLER), failedTurn.id, {
      outcome: 'failed',
      error: {
        code,
        message: 'Raw provider body must not leak.',
      },
    });
    await shutdownCoreStorageClient(fixture.dataRoot);
    const reopened = await getTurn(as(MEMBER), failedTurn.id);
    const presented = projectProductTurn({ ...reopened, items: [] });
    expect(presented.error?.code).toBe(code);
    expect(presented.error?.presentation?.class).toBe(
      code === 'gateway_provider_rate_limited' ? 'system' : 'needs-you'
    );
    expect(presented.error?.presentation?.summary).not.toContain('Raw provider body');
  }
});

it('A-PRT-58..61, A-PRT-72, A-POL-106: normal completion ends pending action_read approval while leaving action_call open, and failed/cancelled Turns end both', async () => {
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, { access: 'write' });
  const argsJson = JSON.stringify({ key: { origin: 'connector', entryId: 'c1', actionId: 'a1' } });
  const argsDigest = `sha256:${sha256CanonicalJson(JSON.parse(argsJson))}`;
  const readCaller = {
    actorId: MEMBER.userId,
    actorAuthority: {
      isDeploymentAdministrator: false,
      policyPermits: true,
      policyVersionId: 'pol_v1',
    },
  };

  const raiseBoth = async (turnId: string, threadId: string) => {
    const readGateId = allocateEntityId('ar');
    const writeGateId = allocateEntityId('ar');
    await createGate(fixture.dataRoot, target, {
      requestId: readGateId,
      workspaceId: fixture.workspaceId,
      threadId,
      raisingTurnId: turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      responsibleUserId: MEMBER.userId,
      expectedGeneration: 1,
      expectedTurnRevision: 2,
      blocking: false,
      approval: { kind: 'permission', title: 'Read action', description: 'Read external data.' },
      call: {
        serverId: OPENKIT_GENERATIVE_MCP_ID,
        toolName: 'action_read',
        canonicalArgumentsJson: argsJson,
        argumentsDigest: argsDigest,
      },
    });
    const writeGate = await createGate(fixture.dataRoot, target, {
      requestId: writeGateId,
      workspaceId: fixture.workspaceId,
      threadId,
      raisingTurnId: turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'worker',
      responsibleUserId: MEMBER.userId,
      expectedGeneration: 1,
      expectedTurnRevision: 2,
      blocking: false,
      approval: { kind: 'permission', title: 'Write action', description: 'Write external data.' },
      call: {
        serverId: OPENKIT_GENERATIVE_MCP_ID,
        toolName: 'action_call',
        canonicalArgumentsJson: argsJson,
        argumentsDigest: argsDigest,
      },
    });
    return { readGateId, writeGateId, writeGate };
  };

  // Case 1: Normal completion (T9) ends pending action_read and keeps action_call open and decidable.
  const completedThread = await createConversationThread();
  const completedTurn = await createTurn(as(MEMBER), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: completedThread.id,
      triggerActor: { kind: 'user', id: MEMBER.userId },
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Completed Turn with read + write approvals',
    start: true,
  });
  const cGates = await raiseBoth(completedTurn.id, completedThread.id);
  await endTurn(as(CORE_CALLER), completedTurn.id, { outcome: 'completed' });

  expect(await getGate(fixture.dataRoot, target, cGates.readGateId, readCaller)).toMatchObject({
    state: 'ended',
    ending: 'invalidated',
    invalidatingEvent: 'turn_ended',
    disposition: 'denied-not-executed',
  });
  expect(await getGate(fixture.dataRoot, target, cGates.writeGateId, readCaller)).toMatchObject({
    state: 'pending',
  });
  const grantedWrite = await respondGate(fixture.dataRoot, target, {
    approvalRequestId: cGates.writeGateId,
    workspaceId: fixture.workspaceId,
    threadId: completedThread.id,
    turnId: completedTurn.id,
    decision: 'granted',
    actorId: MEMBER.userId,
    actorAuthority: readCaller.actorAuthority,
    requestId: randomUUID(),
    expectedUpdatedAt: cGates.writeGate.updatedAt,
    expectedGeneration: 1,
    expectedTurnRevision: 3,
  });
  expect(grantedWrite.record).toMatchObject({ state: 'resolved', resolution: 'granted' });

  // Case 2 & 3: Failed (T10) and Cancelled (T11) Turns end BOTH action_read and action_call.
  for (const outcome of ['failed', 'cancelled'] as const) {
    const t = await createConversationThread();
    const turn = await createTurn(as(MEMBER), {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: t.id,
        triggerActor: { kind: 'user', id: MEMBER.userId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: `Turn ending as ${outcome}`,
      start: true,
    });
    const gates = await raiseBoth(turn.id, t.id);
    if (outcome === 'failed') {
      await endTurn(as(CORE_CALLER), turn.id, {
        outcome: 'failed',
        error: { code: 'worker_turn_failed', message: 'Failed.' },
      });
    } else {
      await cancelTurn(as(MEMBER), turn.id, { outcome: 'cancelled' });
    }
    for (const id of [gates.readGateId, gates.writeGateId]) {
      expect(await getGate(fixture.dataRoot, target, id, readCaller)).toMatchObject({
        state: 'ended',
        ending: 'invalidated',
        disposition: 'denied-not-executed',
      });
    }
  }
});

it('A-WRK-20: exactly one start may name a confirmed Task and a different model cannot replace it', async () => {
  const parent = await createConversationThread(MEMBER, 'workspace');
  const requestId = randomUUID();
  const input = {
    requestId,
    actor: { kind: 'user' as const, id: MEMBER.userId },
    authentication: null,
    parentThreadId: parent.id,
    facts: {
      text: 'Verify the receiving Turn.',
      agentId: 'codex-worker',
      logicalModelId: 'core',
      agentProfileId: null,
      configVersion: 1,
      captureCoverage: { scope: 'server' as const, value: 'on' as const },
    },
  };
  const starts = await Promise.all([
    startHandoffTask(as(MEMBER), input),
    startHandoffTask(as(MEMBER), input),
  ]);
  expect.soft(starts.filter(Boolean)).toHaveLength(1);
  await shutdownCoreStorageClient(fixture.dataRoot);
  expect.soft(await startHandoffTask(as(MEMBER), input)).toBe(false);
  await expect(
    startHandoffTask(as(MEMBER), {
      ...input,
      facts: { ...input.facts, logicalModelId: 'smart' },
    })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  const { taskThreadId, taskTurnId } = handoffIds(requestId);
  expect(await listThreadTurnMetadata(as(MEMBER), taskThreadId)).toHaveLength(1);
  expect(await getTurn(as(MEMBER), taskTurnId)).toMatchObject({ logicalModelId: 'core' });
});
