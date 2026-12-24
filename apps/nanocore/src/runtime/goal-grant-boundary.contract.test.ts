// openkit-test-platform: posix
import { afterAll, describe, expect, it } from 'vitest';
import { ok } from '../test-support/core-process.js';
import { arrangeGoalResult, disposeGoals } from '../test-support/goals.js';

/*
 * Contract of `A-PRT-59` for the two command intents whose whole effect is in the Goal: the approval
 * of a Plan and the acceptance of a result. The Goal consumes such a grant in the write that stores
 * the decision. So a person never sees a grant without its effect, an effect without its grant, or a
 * grant that waits. An intent whose effect belongs to another owner still waits for that owner.
 */

afterAll(disposeGoals);

type Arranged = Awaited<ReturnType<typeof arrangeGoalResult>>;
const PLAN = 'goal.plan.approve';
const RESULT = 'goal.completion.accept';

const requestOf = async ({ read }: Pick<Arranged, 'read'>, requestId: string) =>
  (await read()).requests.find((request: { requestId: string }) => request.requestId === requestId);

/** The request whose decision a case examines, and what the Goal says about its effect. */
const intents = [
  {
    operation: PLAN,
    raise: ({ proposePlan }: Arranged) => proposePlan(),
    effect: (goal: Record<string, unknown>) => goal.activePlanVersionId,
    effectOf: (request: { exactIntent: { planVersionId: string } }) =>
      request.exactIntent.planVersionId,
  },
  {
    operation: RESULT,
    raise: async ({ result }: Arranged) => result,
    effect: (goal: Record<string, unknown>) =>
      (goal.disposition as { kind: string } | null)?.kind ?? null,
    effectOf: () => 'accepted',
  },
] as const;

describe.each(intents)('A-PRT-59: the grant of $operation', (intent) => {
  it('is claimed and executed in the same change that has its effect, also after a crash', async () => {
    const goal = await arrangeGoalResult();
    const request = await intent.raise(goal);
    expect(request).toMatchObject({ state: 'pending', claim: 'unclaimed', disposition: null });
    const before = await goal.read();
    const decided = ok(await goal.decide(intent.operation, request.requestId));
    const granted = {
      state: 'resolved',
      resolution: 'granted',
      decidingActorId: goal.owner.userId,
      claim: 'finished',
      disposition: 'approved-executed',
      exactIntent: request.exactIntent,
    };
    // The answer of the decision itself shows both. No later Turn or command adds the effect.
    expect(
      decided.requests.find((one: { requestId: string }) => one.requestId === request.requestId)
    ).toMatchObject(granted);
    expect(intent.effect(decided.goal)).toBe(intent.effectOf(request));
    expect(intent.effect(before.goal)).not.toBe(intent.effectOf(request));

    await goal.restart();
    expect(await requestOf(goal, request.requestId)).toMatchObject(granted);
    expect(intent.effect((await goal.read()).goal)).toBe(intent.effectOf(request));
  });

  it('does not exist when the Goal was cancelled before the decision', async () => {
    const goal = await arrangeGoalResult();
    const request = await intent.raise(goal);
    const before = await goal.read();
    const preview = ok(
      await goal.call('work.cascade-preview', {
        ...goal.address,
        action: 'goal.cancel',
      })
    );
    ok(
      await goal.call('goal.cancel', {
        ...goal.address,
        expectedRevision: before.goal.changeRevision,
        reason: 'Abandoned',
        ...(preview.confirmationRequired
          ? { confirmCascadeDigest: preview.confirmationDigest }
          : {}),
      })
    );
    expect((await goal.decide(intent.operation, request.requestId)).status).toBe(409);
    expect(await requestOf(goal, request.requestId)).toMatchObject({
      state: 'ended',
      reason: 'goal-cancelled',
      resolution: 'denied',
      disposition: 'denied-not-executed',
    });
    const { goal: after } = await goal.read();
    expect(after.disposition).toMatchObject({ kind: 'cancelled' });
    expect(after.activePlanVersionId).toBe(before.goal.activePlanVersionId);
  });

  it('does not exist when the person may not decide', async () => {
    const goal = await arrangeGoalResult();
    const request = await intent.raise(goal);
    const before = await goal.read();
    const refused = await goal.decide(
      intent.operation,
      request.requestId,
      'granted',
      goal.member.session
    );
    expect(refused.status).toBe(403);
    expect(await requestOf(goal, request.requestId)).toEqual(request);
    expect(intent.effect((await goal.read()).goal)).toBe(intent.effect(before.goal));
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
  expect(await requestOf(goal, goal.result.requestId)).toMatchObject({
    state: 'pending',
    resolution: null,
    claim: 'unclaimed',
    disposition: null,
  });
  expect((await goal.read()).goal.disposition).toBeNull();
});
