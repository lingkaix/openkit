import { randomUUID } from 'node:crypto';
import type { CascadePreviewResponse, ThreadDashboardResponse } from '@openkit/app-api-schemas';
import { isSealedTurnTerminal } from '@openkit/protocol';
import { type GoalView, GoalViewSchema } from '@openkit/protocol/retained';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchWhenCaptureAllows } from './_lib/capture-fence.js';
import {
  listedLocalWorkspaceId,
  type NanoCoreHarness,
  readTurnEventsUntil,
  removeDataRoot,
  startNanoCoreHarness,
} from './_lib/harness.js';

async function readApprovalOutcome(
  baseUrl: string,
  { workspaceId, threadId, goalId, pendingRequestId }: Record<string, unknown>
): Promise<string> {
  try {
    const response = await fetch(`${baseUrl}/api/app/operations/goal.read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, threadId, goalId }),
      signal: AbortSignal.timeout(2_000),
    });
    if (response.ok) {
      const view = GoalViewSchema.parse(await response.json());
      const request = view.requests.find((item) => item.requestId === pendingRequestId);
      if (view.goal && request) {
        return JSON.stringify({
          resolution: request.resolution,
          claim: request.claim,
          planActive: view.goal.activePlanVersionId !== null,
        });
      }
    }
  } catch {
    // Readback is diagnostic. The approval response still determines the assertion.
  }
  return 'readback unavailable';
}

let harness: NanoCoreHarness | null = null;
afterEach(async () => {
  if (harness) {
    await harness.stop();
    await removeDataRoot(harness.dataRoot);
    harness = null;
  }
});
describe('Goal atomic cutover e2e', () => {
  it('uses derived commands for one continuous intent, exact proposed Plan, human resolution, cards and cancellation', async () => {
    harness = await startNanoCoreHarness({ useSimulator: false });
    const workspaceId = await listedLocalWorkspaceId(harness.baseUrl);
    const originRequestId = randomUUID();
    const origin = await fetchWhenCaptureAllows(
      `${harness.baseUrl}/api/app/operations/thread.create`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': originRequestId },
        body: JSON.stringify({ workspaceId, name: 'Source conversation' }),
      }
    );
    expect(origin.status).toBe(200);
    const originThreadId = ((await origin.json()) as { id: string }).id;
    const isRead = (id: string) => id === 'goal.read' || id === 'work.cascade-preview';
    async function call(id: string, input: Record<string, unknown>) {
      const requestId = isRead(id) ? undefined : randomUUID();
      const readApprovalFingerprint =
        id === 'goal.plan.approve' ? harness!.startStderrFingerprint() : undefined;
      const send = readApprovalFingerprint ? fetch : fetchWhenCaptureAllows;
      const response = await send(`${harness!.baseUrl}/api/app/operations/${id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(requestId === undefined ? {} : { 'x-openkit-request-id': requestId }),
        },
        body: JSON.stringify(input),
      });
      const message = await response.clone().text();
      let diagnostic = '';
      if (readApprovalFingerprint && response.status === 500) {
        const fingerprint = readApprovalFingerprint();
        const outcome = await readApprovalOutcome(harness!.baseUrl, input);
        diagnostic = `\n${id} request ${requestId}: ${outcome}\nApproval stderr: ${fingerprint}`;
      }
      return { response, message: message + diagnostic };
    }
    async function operation<T = GoalView>(id: string, input: Record<string, unknown>): Promise<T> {
      const { response, message } = await call(id, input);
      expect(response.status, message).toBe(200);
      return (await response.json()) as T;
    }
    /**
     * Cancels the Goal as the client of a person does: it reads what stops with it, and confirms that
     * when work runs. The Coordinator can begin or end a Turn in between; Core then changes nothing, and
     * the person confirms what stops now.
     */
    async function expectGoalNotStopping(goal: Record<string, unknown>): Promise<void> {
      const current = (await operation('goal.read', goal)).goal;
      expect(current?.disposition).toBeNull();
      expect(current?.stopping ?? null).toBeNull();
    }
    async function cancelGoal(input: Record<string, unknown>): Promise<GoalView> {
      const { expectedRevision, reason, ...goal } = input;
      await expectGoalNotStopping(goal);
      for (let attempt = 1; ; attempt += 1) {
        const preview = await operation<CascadePreviewResponse>('work.cascade-preview', {
          ...goal,
          action: 'goal.cancel',
        });
        const { response, message } = await call('goal.cancel', {
          ...goal,
          expectedRevision,
          reason,
          ...(preview.confirmationRequired
            ? { confirmCascadeDigest: preview.confirmationDigest }
            : {}),
        });
        if (response.status === 200) return (await response.json()) as GoalView;
        const refusal = (await response.json()) as { code?: string };
        expect(refusal.code, message).toBe('cascade_confirmation_required');
        expect(attempt, message).toBeLessThan(5);
        await expectGoalNotStopping(goal);
      }
    }
    const created = await operation('goal.create', {
      workspaceId,
      originThreadId,
      intent: 'Review a release design',
    });
    const scope = {
      workspaceId,
      threadId: created.goal!.threadId,
      goalId: created.goal!.goalId,
    };
    expect(created.tasks).toEqual([]);
    expect(created.goal!.activePlanVersionId).toBeNull();
    const cards = await operation('goal.card.create', {
      ...scope,
      description: 'Design schema',
      priority: 1,
    });
    const card = cards.cards[0]!;
    await operation('goal.card.edit', {
      ...scope,
      cardId: card.cardId,
      expectedRevision: 0,
      description: 'Design schema with examples',
      priority: 2,
    });
    const selector = { workspaceId: scope.workspaceId, threadId: scope.threadId };
    let dashboard = await operation<ThreadDashboardResponse>('thread.dashboard', selector);
    let read: GoalView;
    for (;;) {
      const coordinator =
        dashboard.turns.find((turn) => !isSealedTurnTerminal(turn.status)) ??
        dashboard.turns.at(-1);
      expect(coordinator).toMatchObject({ agentId: 'goal-coordinator', threadId: scope.threadId });
      const events = await readTurnEventsUntil(
        harness.baseUrl,
        scope.workspaceId,
        scope.threadId,
        coordinator!.id,
        (event) => event.event === 'turn.completed'
      );
      expect(events.at(-1)).toMatchObject({
        event: 'turn.completed',
        threadId: scope.threadId,
        turnId: coordinator!.id,
        data: { type: 'turn-completed', turn: { id: coordinator!.id } },
      });
      const before = await operation('goal.read', scope);
      dashboard = await operation<ThreadDashboardResponse>('thread.dashboard', selector);
      read = await operation('goal.read', scope);
      if (
        before.goal!.changeRevision === read.goal!.changeRevision &&
        before.goal!.consideredRevision === read.goal!.consideredRevision &&
        read.goal!.consideredRevision === read.goal!.changeRevision &&
        dashboard.turns.every((turn) => isSealedTurnTerminal(turn.status))
      )
        break;
    }
    const proposed = await operation('goal.plan.propose', {
      ...scope,
      expectedRevision: read.goal!.changeRevision,
      goalDomain: {
        id: 'release-design',
        scope: {
          subjects: [{ kind: 'agent', id: 'local-worker' }],
          actions: ['knowledge.read'],
          resources: [
            {
              kind: 'container',
              container: {
                kind: 'goal',
                id: scope.goalId,
                owner: { kind: 'workspace', workspaceId: scope.workspaceId },
              },
            },
          ],
        },
        lifetime: {
          anchor: {
            kind: 'goal',
            id: scope.goalId,
            owner: { kind: 'workspace', workspaceId: scope.workspaceId },
          },
        },
      },
      commitment: {
        intentBasis: { revision: 0, intent: created.goal!.intent },
        cards: [
          {
            cardId: card.cardId,
            revision: 1,
            description: 'Design schema with examples',
            priority: 2,
          },
        ],
        permittedAdjustments: 'Research without implementation',
        completionEvidence: ['Reviewed report'],
        boundaries: 'No external publication',
      },
    });
    const version = proposed.versions[0]!;
    await operation('goal.intent.revise', {
      ...scope,
      expectedRevision: 0,
      intent: 'Review a release design without implementation',
    });
    const granted = await operation('goal.plan.approve', {
      ...scope,
      pendingRequestId: version.pendingRequestId,
      decision: 'granted',
    });
    expect(
      granted.requests.find((request) => request.requestId === version.pendingRequestId)
    ).toMatchObject({ resolution: 'granted', claim: 'finished' });
    expect(granted.goal!.activePlanVersionId).toBe(version.planVersionId);
    expect(granted.versions[0]!.bytes).toBe(version.bytes);
    expect(granted.tasks).toEqual([]);
    const ended = await cancelGoal({
      ...scope,
      expectedRevision: granted.goal!.changeRevision,
      reason: 'Person stops the outcome',
    });
    expect(
      ended.goal!.disposition?.kind === 'cancelled' ||
        ended.goal!.stopping?.target_terminal === 'Cancelled'
    ).toBe(true);
    let observed = ended;
    while (!observed.goal!.disposition) {
      const stoppingDashboard = await operation<ThreadDashboardResponse>(
        'thread.dashboard',
        selector
      );
      const blocking = stoppingDashboard.turns.find((turn) => !isSealedTurnTerminal(turn.status));
      if (!blocking) {
        const latest = await operation('goal.read', scope);
        expect(latest.goal!.disposition?.kind).toBe('cancelled');
        observed = latest;
        break;
      }
      expect(blocking).toMatchObject({ agentId: 'goal-coordinator', threadId: scope.threadId });
      const events = await readTurnEventsUntil(
        harness.baseUrl,
        scope.workspaceId,
        scope.threadId,
        blocking.id,
        (event) => event.event === 'turn.completed'
      );
      expect(events.at(-1)).toMatchObject({
        event: 'turn.completed',
        threadId: scope.threadId,
        turnId: blocking.id,
      });
      observed = await operation('goal.read', scope);
    }
    expect(observed.goal!.disposition?.kind).toBe('cancelled');
    expect((await operation('goal.read', scope)).goal!.intentHistory).toHaveLength(2);
    const retired = await fetch(
      `${harness.baseUrl}/api/app/workspaces/${scope.workspaceId}/threads/${scope.threadId}/goal/step`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }
    );
    expect(retired.status).toBe(404);
  });
});
