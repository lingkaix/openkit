import { randomUUID } from 'node:crypto';
import { allocateEntityId, LifecycleGateError } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { goalOperations } from '../goals/goal-commands.js';
import { stopAgent } from '../history/agent-stop.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { type GoalFact, goalState, readGoal } from './lifecycle-bindings-agents.js';
import { runLifecycleTransition } from './lifecycle-commit-p03.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const caller = {
  kind: 'user' as const,
  userId,
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
const actor = { kind: 'session' as const, userId };
let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([userId]);
});
afterEach(() => fixture.close());

async function setup(missingChild = false) {
  const { dataRoot, workspaceId, workspace } = fixture;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const create = {
    caller,
    actor,
    workspaceId,
    operation: 'goal.create' as const,
    requestId: randomUUID(),
    intent: 'Map the lake.',
  };
  const view = (await client.write(target, goalOperations.ops['goal.create'], create)).value;
  const { goalId, threadId } = view.goal!;
  const subjectKey = { goalId, workspaceId };
  if (missingChild) {
    // A child citation whose Task record is absent. The owner has no operation that leaves one.
    workspace
      .prepare(
        'INSERT INTO goal_card_tasks(thread_id,goal_id,card_id,payload_json) VALUES(?,?,?,?)'
      )
      .run(allocateEntityId('th'), goalId, 'gc_test', '{}');
  }
  const store = controlStoreFor(workspace);
  function stop() {
    store.write((tx) =>
      stopAgent(
        {
          tx,
          owner: { kind: 'workspace', workspaceId },
          contentRoot: null,
          now: at,
          requestId: null,
          generation: 1,
        },
        { threadId, scopeKey: JSON.stringify([workspaceId, 1, 'goal', goalId]) },
        at
      )
    );
  }
  const state = () => store.read((tx) => goalState(readGoal(tx, subjectKey)!));
  const at = new Date().toISOString();
  function transition(
    edgeId: 'G1_' | 'G2_' | 'G3_' | 'G4_' | 'G5_' | 'G6_' | 'G7_',
    next: Partial<GoalFact>,
    policyAllows = true
  ) {
    return store.write((tx) => {
      const before = readGoal(tx, subjectKey)!.goal;
      return runLifecycleTransition(tx, {
        object: 'Goal',
        ownerModule: 'History',
        edgeId,
        subjectKey,
        originalKey: randomUUID(),
        expectedVersion: before.changeRevision,
        committedAt: at,
        evidence: {
          generation: 1,
          policyAllows,
          deadlineAt: new Date(Date.parse(at) + 60000).toISOString(),
        },
        decide: () => ({
          authorized: true,
          patch: { ...before, ...next, changeRevision: before.changeRevision + 1 },
        }),
      });
    });
  }
  return { state, transition, threadId, goalId, stop, client, create, target, at };
}

it('A-STO-30: the Workspace has no separate table of Goal Plan versions', () => {
  const tables = fixture.workspace
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('goals', 'goal_cards', 'goal_card_tasks', 'goal_plan_versions') ORDER BY name"
    )
    .all();
  expect(tables).toEqual([{ name: 'goal_card_tasks' }, { name: 'goal_cards' }, { name: 'goals' }]);
});

it('goal.create checks the same Thread closure before returning a stored receipt', async () => {
  const { threadId, create, client, target } = await setup();
  const restricted = {
    ...caller,
    closed: { threadIds: [threadId], restrictedThreadIds: [], workspaceIds: [] },
  };
  await expect(
    client.write(target, goalOperations.ops['goal.create'], { ...create, caller: restricted })
  ).rejects.toMatchObject({ code: 'not_found' });
  await expect(
    client.read(target, goalOperations.ops.read, {
      threadId,
      workspaceId: fixture.workspaceId,
      caller: restricted,
    })
  ).rejects.toMatchObject({ code: 'not_found' });
});

it('G1_ and G2_ require current Policy to resume or pause; G7_ requires a stopped Coordinator', async () => {
  const { state, transition, at } = await setup();
  const pause = { paused: { reason: 'Away', actorId: userId, at } };
  expect(state()).toBe('Active');
  expect(() => transition('G2_', pause, false)).toThrow(LifecycleGateError);
  expect(state()).toBe('Active');
  transition('G2_', pause);
  expect(state()).toBe('Blocked');
  expect(() => transition('G1_', { paused: null }, false)).toThrow(LifecycleGateError);
  expect(state()).toBe('Blocked');
  transition('G1_', { paused: null });
  expect(state()).toBe('Active');
  const facts = { reason: 'Cancelled', actorId: userId, at };
  transition('G3_', { stopping: { ...facts, target_terminal: 'Cancelled' } });
  expect(state()).toBe('Stopping');
  expect(() => transition('G7_', { disposition: { kind: 'cancelled', ...facts } })).toThrow(
    LifecycleGateError
  );
  expect(state()).toBe('Stopping');
});

it('G4_ and G7_ never treat a missing child record as terminal evidence', async () => {
  const { state, transition, at, stop } = await setup(true);
  const facts = { reason: 'Cancelled', actorId: userId, at };
  transition('G2_', { paused: { reason: 'Away', actorId: userId, at } });
  expect(state()).toBe('Blocked');
  transition('G4_', { stopping: { ...facts, target_terminal: 'Cancelled' } });
  stop();
  expect(() => transition('G7_', { disposition: { kind: 'cancelled', ...facts } })).toThrow(
    LifecycleGateError
  );
  expect(state()).toBe('Stopping');
});
