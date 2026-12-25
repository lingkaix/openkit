// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  type ModelReply,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';

/*
 * A-PRT-110, A-PRT-111, A-PRT-112, A-PRT-25:
 * When a Core-answered submission runs past Core's 50-second bounded wait, Core returns 202
 * Accepted with the live running Turn and truthful continuation text instead of letting the
 * caller's connection time out. The Turn keeps running independently, a repeat never starts a
 * second Turn or model call, and turn.read later shows either the complete answer or the failure.
 */

const ASSISTANT = 'internal-role:assistant';
const EXPECTED_CONTINUES_EXPLANATION =
  'The work continues. The answer, or the reason why there is none, will appear in this conversation.';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function openPrivateThread(person: typeof team.owner, name: string): Promise<string> {
  return ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name, visibility: 'private' },
      person.session
    )
  ).id as string;
}

/** Calls one public operation with a 90-second client timeout so Core's 50-second wait decides. */
function patientCall(
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller,
  requestId: string = randomUUID()
) {
  return core.request(
    `/api/app/operations/${operation}`,
    {
      headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(90_000),
    },
    caller
  );
}

describe('long Core-answered turns return 202 and keep running', () => {
  it('returns 202 after 50s for administration and assistant submissions while fast calls and busy/replay checks overlap, then settles via turn.read', async () => {
    const held = new Map<string, PromiseWithResolvers<ModelReply>>();
    const reached = new Set<string>();
    const registerHold = (marker: string) => {
      const deferred = Promise.withResolvers<ModelReply>();
      held.set(marker, deferred);
      return deferred;
    };
    const adminDeferred = registerHold('LONG-ADMIN-HOLD');
    const assistantDeferred = registerHold('LONG-ASSISTANT-HOLD');
    const failDeferred = registerHold('LONG-FAIL-HOLD');

    provider.answer = (request) => {
      for (const [marker, deferred] of held) {
        if (request.raw.includes(marker)) {
          reached.add(marker);
          return deferred.promise;
        }
      }
      return { text: 'Quick answer.' };
    };

    const ownerThread = await openPrivateThread(team.owner, 'Long Assistant');
    const memberThread = await openPrivateThread(team.member, 'Long Failure');
    const quickThread = await openPrivateThread(team.administrator, 'Quick Assistant');

    const adminRequestId = randomUUID();
    const assistantRequestId = randomUUID();
    const failRequestId = randomUUID();

    // Start all three held submissions at t=0 so they share one 50-second wait window.
    const adminPending = patientCall(
      'administration.conversation-submit',
      { input: 'LONG-ADMIN-HOLD: prepare status report.' },
      team.administrator.session,
      adminRequestId
    );
    const assistantPending = patientCall(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: ownerThread,
        targetRef: ASSISTANT,
        input: 'LONG-ASSISTANT-HOLD: summarize the workspace.',
      },
      team.owner.session,
      assistantRequestId
    );
    const failPending = patientCall(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: memberThread,
        targetRef: ASSISTANT,
        input: 'LONG-FAIL-HOLD: trigger provider failure after 202.',
      },
      team.member.session,
      failRequestId
    );

    // Wait until all three held requests have reached the model provider.
    await expect.poll(() => reached.size, { timeout: 20_000 }).toBe(3);

    // Overlap fast calls, busy-thread refusal, and exact replay with the 50-second wait.
    const quickAssistant = await core.call(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: quickThread,
        targetRef: ASSISTANT,
        input: 'Quick question while others wait.',
      },
      team.administrator.session
    );
    expect(quickAssistant.status).toBe(200);
    expect(quickAssistant.body).toMatchObject({
      outcome: 'answered',
      turn: { status: 'completed' },
      item: { type: 'assistant-message', text: 'Quick answer.' },
    });

    const busyReply = await core.call(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: ownerThread,
        targetRef: ASSISTANT,
        input: 'Second message while the first is still running.',
      },
      team.owner.session
    );
    expect(busyReply.status).toBe(409);
    expect(busyReply.body.code).toBe('thread_busy');

    const requestsBeforeReplay = provider.requests.length;
    const inFlightReplay = patientCall(
      'conversation.submit',
      {
        workspaceId: team.workspaceId,
        threadId: ownerThread,
        targetRef: ASSISTANT,
        input: 'LONG-ASSISTANT-HOLD: summarize the workspace.',
      },
      team.owner.session,
      assistantRequestId
    );

    // All three held submissions and the in-flight replay return 202 Accepted after 50 seconds.
    const [adminReply, assistantReply, failReply, replayReply] = await Promise.all([
      adminPending,
      assistantPending,
      failPending,
      inFlightReplay,
    ]);

    expect(provider.requests).toHaveLength(requestsBeforeReplay);

    for (const reply of [adminReply, assistantReply, failReply, replayReply]) {
      expect(reply.status, reply.raw).toBe(202);
      expect(reply.body).toMatchObject({
        outcome: 'accepted',
        explanation: EXPECTED_CONTINUES_EXPLANATION,
        turn: { status: 'running' },
        item: { type: 'user-message' },
      });
    }
    expect(replayReply.body.turn.id).toBe(assistantReply.body.turn.id);

    // Settle all three held provider calls after the 202 responses arrived.
    adminDeferred.resolve({ text: 'Long administration answer complete.' });
    assistantDeferred.resolve({ text: 'Long assistant answer complete.' });
    failDeferred.resolve({ status: 500, message: 'upstream-secret-9912' });

    const readTurn = (
      body: {
        receivingWorkspaceId: string;
        receivingThreadId: string;
        turn: { id: string };
      },
      session: string
    ) =>
      core
        .call(
          'turn.read',
          {
            workspaceId: body.receivingWorkspaceId,
            threadId: body.receivingThreadId,
            turnId: body.turn.id,
          },
          session
        )
        .then((reply) => ok(reply));

    await expect
      .poll(() => readTurn(adminReply.body, team.administrator.session), { timeout: 20_000 })
      .toMatchObject({
        id: adminReply.body.turn.id,
        status: 'completed',
        items: expect.arrayContaining([
          expect.objectContaining({
            type: 'assistant-message',
            text: 'Long administration answer complete.',
          }),
        ]),
      });

    await expect
      .poll(() => readTurn(assistantReply.body, team.owner.session), { timeout: 20_000 })
      .toMatchObject({
        id: assistantReply.body.turn.id,
        status: 'completed',
        items: expect.arrayContaining([
          expect.objectContaining({
            type: 'assistant-message',
            text: 'Long assistant answer complete.',
          }),
        ]),
      });

    await expect
      .poll(() => readTurn(failReply.body, team.member.session), { timeout: 20_000 })
      .toMatchObject({
        id: failReply.body.turn.id,
        status: 'failed',
        error: { code: expect.any(String), message: expect.any(String) },
      });
    const failedTurn = await readTurn(failReply.body, team.member.session);
    expect(JSON.stringify(failedTurn)).not.toContain('upstream-secret-9912');

    // Exactly one Turn exists in each Thread, and an exact replay after completion returns 200.
    const adminItems = ok(
      await core.call(
        'thread.items',
        {
          workspaceId: adminReply.body.receivingWorkspaceId,
          threadId: adminReply.body.receivingThreadId,
          limit: 100,
        },
        team.administrator.session
      )
    ).items as Array<{ turnId: string }>;
    expect(new Set(adminItems.map(({ turnId }) => turnId)).size).toBe(1);

    const postReplay = await core.call(
      'administration.conversation-submit',
      { input: 'LONG-ADMIN-HOLD: prepare status report.' },
      team.administrator.session,
      adminRequestId
    );
    expect(postReplay.status).toBe(200);
    expect(postReplay.body).toMatchObject({
      outcome: 'answered',
      turn: { id: adminReply.body.turn.id, status: 'completed' },
      item: { type: 'assistant-message', text: 'Long administration answer complete.' },
    });
    expect(provider.requests).toHaveLength(requestsBeforeReplay);
  }, 120_000);
});
