// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { ok } from '../test-support/core-process.js';
import { confirmCascade, expectGoalNotCancelling } from '../test-support/goal-work.js';
import { arrangeGoalResult, disposeGoals } from '../test-support/goals.js';

afterAll(disposeGoals);

const RESULT = 'goal.completion.accept';

/** Read the actual completion request, even when another request is also on the board. */
async function requestOf({ read, result }: Awaited<ReturnType<typeof arrangeGoalResult>>) {
  return (await read()).requests.find(
    (request: { requestId: string }) => request.requestId === result.requestId
  );
}

describe('A-PRT-59: the grant of goal.completion.accept', () => {
  it('is claimed and executed in the same change that has its effect, also after a crash', async () => {
    const goal = await arrangeGoalResult();
    const { requestId: pendingRequestId, exactIntent } = goal.result;
    expect(await requestOf(goal)).toMatchObject({
      state: 'pending',
      claim: 'unclaimed',
      disposition: null,
    });
    expect((await goal.read()).goal.disposition).toBeNull();
    const command = { ...goal.address, pendingRequestId, decision: 'granted' };
    const requestId = randomUUID();
    const accepted = ok(await goal.call(RESULT, command, requestId));
    const granted = {
      requestId: pendingRequestId,
      state: 'resolved',
      resolution: 'granted',
      decidingActorId: goal.owner.userId,
      claim: 'finished',
      disposition: 'approved-executed',
      exactIntent,
    };
    expect(accepted.requests).toContainEqual(expect.objectContaining(granted));
    expect(accepted.goal.disposition).toMatchObject({
      kind: 'accepted',
      pendingRequestId,
      actorId: goal.owner.userId,
    });
    expect(accepted.goal.disposition.candidate).toEqual(exactIntent.candidate);

    // A-PRT-57: neither exact retry nor a conflicting answer can apply another result.
    await goal.restart();
    expect(await requestOf(goal)).toMatchObject(granted);
    const recovered = await goal.read();
    expect(recovered.goal.disposition).toEqual(accepted.goal.disposition);
    const replay = ok(await goal.call(RESULT, command, requestId));
    expect(replay.goal.disposition).toEqual(accepted.goal.disposition);
    expect((await goal.call(RESULT, { ...command, decision: 'denied' }, requestId)).status).toBe(
      409
    );
    expect(await goal.read()).toEqual(recovered);
  });

  it('does not exist when the Goal was cancelled before the decision', async () => {
    const goal = await arrangeGoalResult();
    const before = await goal.read();
    ok(
      await confirmCascade({
        call: goal.call,
        operation: 'goal.cancel',
        address: goal.address,
        input: { expectedRevision: before.goal.changeRevision, reason: 'Abandoned' },
        unchanged: async () => {
          expectGoalNotCancelling((await goal.read()).goal);
        },
      })
    );
    expect((await goal.decide(RESULT, goal.result.requestId)).status).toBe(409);
    expect(await requestOf(goal)).toMatchObject({
      state: 'ended',
      reason: 'goal-cancelled',
      resolution: 'denied',
      disposition: 'denied-not-executed',
    });
    expect((await goal.read()).goal.disposition).toMatchObject({ kind: 'cancelled' });
  });

  it('does not exist when the person may not decide', async () => {
    const goal = await arrangeGoalResult();
    const before = await goal.read();
    const refused = await goal.decide(
      RESULT,
      goal.result.requestId,
      'granted',
      goal.member.session
    );
    expect(refused.status).toBe(403);
    expect(await requestOf(goal)).toEqual(goal.result);
    expect((await goal.read()).goal.disposition).toEqual(before.goal.disposition);
  });
});

it('A-PRT-59: a result that no longer answers the intent gets no grant, and its request stays open', async () => {
  const goal = await arrangeGoalResult();
  const { intentRevision: expectedRevision } = (await goal.read()).goal;
  const intent = 'Publish two field guides';
  ok(await goal.call('goal.intent.revise', { ...goal.address, intent, expectedRevision }));
  expect(await goal.decide(RESULT, goal.result.requestId)).toMatchObject({
    status: 409,
    body: { code: 'goal_request_stale' },
  });
  expect(await requestOf(goal)).toMatchObject({
    state: 'pending',
    resolution: null,
    claim: 'unclaimed',
    disposition: null,
  });
  expect((await goal.read()).goal.disposition).toBeNull();
});
