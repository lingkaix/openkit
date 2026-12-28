import { randomUUID } from 'node:crypto';
import type { CascadePreviewResponse, ThreadDashboardResponse } from '@openkit/app-api-schemas';
import { ApiErrorSchema, isSealedTurnTerminal } from '@openkit/protocol';
import type { GoalView } from '@openkit/protocol/retained';
import { afterEach, expect, it } from 'vitest';
import { fetchWhenCaptureAllows } from './_lib/capture-fence.js';
import {
  listedLocalWorkspaceId,
  type NanoCoreHarness,
  readTurnEventsUntil,
  removeDataRoot,
  startNanoCoreHarness,
} from './_lib/harness.js';

let harness: NanoCoreHarness | undefined;
afterEach(async () => {
  if (harness) {
    await harness.stop();
    await removeDataRoot(harness.dataRoot);
  }
});

it('A-WRK-9: the same cards survive a change of intent and cancellation without a Plan', async () => {
  harness = await startNanoCoreHarness({ useSimulator: false });
  const { baseUrl } = harness;
  const workspaceId = await listedLocalWorkspaceId(baseUrl);
  function post(path: string, input: object, requestId?: string) {
    return fetchWhenCaptureAllows(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(requestId ? { 'x-openkit-request-id': requestId } : {}),
      },
      body: JSON.stringify({ workspaceId, ...input }),
    });
  }
  function call(id: string, input: object) {
    const read = ['goal.read', 'work.cascade-preview', 'thread.dashboard'].includes(id);
    return post(`/api/app/operations/${id}`, input, read ? undefined : randomUUID());
  }
  async function operation<T = GoalView>(id: string, input: object): Promise<T> {
    const reply = await call(id, input);
    expect(reply.status, id).toBe(200);
    return (await reply.json()) as T;
  }
  const origin = await operation<{ id: string }>('thread.create', {
    name: 'Source conversation',
    visibility: 'workspace',
  });
  const created = await operation('goal.create', {
    originThreadId: origin.id,
    intent: 'Review a release design',
  });
  const { threadId, goalId } = created.goal!;
  const scope = { threadId, goalId };
  expect(created.tasks).toEqual([]);
  expect(created).not.toHaveProperty('versions');
  expect(created.goal).not.toHaveProperty('activePlanVersionId');
  expect(created.goal).not.toHaveProperty('proposedPlanVersionId');
  // A-EVO-44: the operation endpoint identifies retired names, unlike an absent route.
  for (const retired of ['goal.plan.propose', 'goal.plan.approve']) {
    const response = await call(retired, scope);
    expect(response.status, retired).toBe(400);
    expect(ApiErrorSchema.parse(await response.json()).code).toBe('unsupported_operation');
  }
  const step = `/api/app/workspaces/${workspaceId}/threads/${threadId}/goal/step`;
  expect((await post(step, {})).status).toBe(404);

  const cards = await operation('goal.card.create', {
    ...scope,
    description: 'Design schema',
    boardOrder: 1,
  });
  const { cardId, revision } = cards.cards[0]!;
  const edit = {
    ...scope,
    cardId,
    expectedRevision: revision,
    description: 'Design schema with examples',
    boardOrder: 2,
  };
  await operation('goal.card.edit', edit);
  expect((await call('goal.card.edit', { ...edit, description: 'Old edit' })).status).toBe(409);
  const revised = await operation('goal.intent.revise', {
    ...scope,
    expectedRevision: created.goal!.intentRevision,
    intent: 'Review a release design without implementation',
  });
  expect(revised.tasks).toEqual([]);
  expect(revised.cards).toMatchObject([
    { cardId, revision: revision + 1, description: edit.description },
  ]);

  async function observeTurn() {
    const dashboard = await operation<ThreadDashboardResponse>('thread.dashboard', { threadId });
    const turn =
      dashboard.turns.find((one) => !isSealedTurnTerminal(one.status)) ?? dashboard.turns.at(-1);
    expect(turn).toMatchObject({ agentId: 'goal-coordinator', threadId });
    const events = await readTurnEventsUntil(
      baseUrl,
      workspaceId,
      threadId,
      turn!.id,
      (event) => event.event === 'turn.completed'
    );
    expect(events.at(-1)).toMatchObject({
      event: 'turn.completed',
      threadId,
      turnId: turn!.id,
      data: { type: 'turn-completed', turn: { id: turn!.id } },
    });
  }
  await observeTurn();
  // A new Turn can invalidate a cancellation preview. Only a new preview can authorize that change.
  for (let attempt = 1; ; attempt++) {
    const current = (await operation('goal.read', scope)).goal!;
    expect(current.disposition).toBeNull();
    expect(current.stopping ?? null).toBeNull();
    const preview = await operation<CascadePreviewResponse>('work.cascade-preview', {
      ...scope,
      action: 'goal.cancel',
    });
    const response = await call('goal.cancel', {
      ...scope,
      expectedRevision: current.changeRevision,
      reason: 'Person stops the outcome',
      ...(preview.confirmationRequired ? { confirmCascadeDigest: preview.confirmationDigest } : {}),
    });
    if (response.status === 200) {
      const { goal } = (await response.json()) as GoalView;
      if (!goal!.disposition) {
        expect(goal!.stopping?.target_terminal).toBe('Cancelled');
        await observeTurn();
      }
      break;
    }
    expect(await response.json()).toMatchObject({ code: 'cascade_confirmation_required' });
    expect(attempt).toBeLessThan(5);
  }
  const read = () => operation('goal.read', scope);
  await expect.poll(async () => (await read()).goal!.disposition?.kind).toBe('cancelled');
  const closed = await read();
  expect(closed.goal!.intentHistory).toHaveLength(2);
  expect(closed.cards).toMatchObject([{ cardId, description: edit.description }]);
});
