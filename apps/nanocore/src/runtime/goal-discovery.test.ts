import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertOperationNames } from '@openkit/app-api-schemas';
import { expect, it, vi } from 'vitest';
import { projectAgentCatalogEntries } from '../agents/catalog-projection.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { createOperationInvocation } from '../operation-composition.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createGoalTools, type GoalWorkerCandidate } from './goal-coordinator.js';
import { executeGoalOperation, readGoalView } from './goal-owner.js';

let executionCallSequence = 0;
const executionContext = () => ({
  callId: `call_execute_${++executionCallSequence}`,
  toolOccurrence: 1,
  signal: new AbortController().signal,
});

/** Uses real operation admission and catalog reads; only live setup resolution is supplied. */
async function fixture(actorKind: 'session' | 'local' = 'session') {
  const root = mkdtempSync(join(tmpdir(), 'goal-discovery-'));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Discovery');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  store.setWorkspaceAgentCatalogProjection(() =>
    projectAgentCatalogEntries([createTestAgentSetup({ agentId: 'selected-worker' }).manifest])
  );
  const actor = { kind: actorKind, userId };
  const db = openWorkspaceDb(root, workspace.id);
  applyScopedMigrations(db);
  const created = await executeGoalOperation(
    'goal.create',
    {
      workspaceId: workspace.id,
      requestId: randomUUID(),
      intent: 'Discover a Worker',
    },
    { actor },
    store,
    db,
    { coreDb }
  );
  const goal = created.goal!;
  const turn = await store.createTurn(
    workspace.id,
    goal.threadId,
    'Discover Workers',
    { kind: 'user', id: actor.userId },
    undefined,
    { agentId: 'goal-coordinator', executorKind: 'coordinator' }
  );
  let candidates: readonly GoalWorkerCandidate[] = [
    { agentId: 'selected-worker', runtime: 'codex', readiness: 'ready', reasons: [] },
  ];
  const resolver = vi.fn(() => candidates);
  const invoke = createOperationInvocation({
    coreDb,
    store,
    repositoryWorkspaceDb: (id) => openWorkspaceDb(root, id),
  });
  const tools = createGoalTools({
    store,
    db,
    actor,
    goalId: goal.goalId,
    turnId: turn.id,
    services: { coreDb },
    invoke,
    workerCandidates: resolver,
  });
  const tool = tools.find((entry) => entry.name === 'agent.list')!;
  return {
    root,
    coreDb,
    store,
    db,
    workspace,
    userId,
    goal,
    turn,
    tool,
    tools,
    resolver,
    setCandidates(value: readonly GoalWorkerCandidate[]) {
      candidates = value;
    },
    async close() {
      vi.restoreAllMocks();
      db.sqlite.close();
      coreDb.sqlite.close();
      await disposeTestStore(root);
    },
  };
}

it.each(['session', 'local'] as const)(
  'discovers through agent.list with exact Workspace scope, no work effect, and fixed Tool membership (%s)',
  async (actorKind) => {
    const f = await fixture(actorKind);
    try {
      const result = await f.tool.execute({}, executionContext());
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0]!.text!)).toEqual({
        items: [
          {
            agentId: 'selected-worker',
            displayName: 'Codex Agent',
            runtime: 'codex',
            readiness: 'ready',
            reasons: [],
          },
        ],
      });
      expect(f.store.listThreads(f.workspace.id)).toHaveLength(1);
      expect(f.store.getTurnLineage(f.turn)?.launchId).toBeNull();
      expect(readGoalView(f.store, f.db, f.goal.goalId).tasks).toEqual([]);
      const names = f.tools.map((tool) => tool.name);
      assertOperationNames(names);
      expect(names).toEqual(
        expect.arrayContaining(['agent.list', 'goal.read', 'evidence.runtime-list'])
      );
      expect(names).not.toContain('agent_list');
      f.setCandidates([]);
      expect(JSON.parse((await f.tool.execute({}, executionContext())).content[0]!.text!)).toEqual({
        items: [],
      });
      expect(f.tools.map((tool) => tool.name)).toEqual(names);
    } finally {
      await f.close();
    }
  }
);

it.each([{ workspaceId: 'other' }, { agentId: 'replacement' }, { goalId: 'other' }])(
  'refuses model-selected discovery context %j',
  async (value) => {
    const f = await fixture();
    try {
      const result = await f.tool.execute(value, executionContext());
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text!)).toMatchObject({ code: 'invalid_request' });
    } finally {
      await f.close();
    }
  }
);

it('preserves blocked supply and refuses a failed catalog read instead of returning an empty set', async () => {
  const f = await fixture();
  try {
    f.setCandidates([
      {
        agentId: 'selected-worker',
        runtime: 'codex',
        readiness: 'blocked',
        reasons: ['Current Worker setup is not ready.'],
      },
    ]);
    expect(
      JSON.parse((await f.tool.execute({}, executionContext())).content[0]!.text!)
    ).toMatchObject({
      items: [{ readiness: 'blocked' }],
    });
    vi.spyOn(f.store, 'getWorkspaceResources').mockImplementation(() => {
      throw new Error('PRIVATE_DIAGNOSTIC_CANARY');
    });
    const result = await f.tool.execute({}, executionContext());
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      code: 'worker_discovery_unavailable',
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_DIAGNOSTIC_CANARY');
  } finally {
    await f.close();
  }
});

it('rechecks actor authority before publishing discovery', async () => {
  const f = await fixture();
  try {
    f.resolver.mockImplementation(() => {
      f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, f.userId))();
      return [{ agentId: 'selected-worker', runtime: 'codex', readiness: 'ready', reasons: [] }];
    });
    const result = await f.tool.execute({}, executionContext());
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('selected-worker');
  } finally {
    await f.close();
  }
});

it('refuses an ended Coordinator', async () => {
  const f = await fixture();
  try {
    await f.store.updateTurn(f.turn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    expect((await f.tool.execute({}, executionContext())).isError).toBe(true);
  } finally {
    await f.close();
  }
});

it('refuses incomplete or oversized discovery without publishing a partial candidate set', async () => {
  const f = await fixture();
  try {
    f.setCandidates([
      { agentId: 'removed-worker', runtime: 'codex', readiness: 'ready', reasons: [] },
    ]);
    expect(
      JSON.parse((await f.tool.execute({}, executionContext())).content[0]!.text!)
    ).toMatchObject({
      code: 'worker_discovery_changed',
    });
    f.setCandidates(
      Array.from({ length: 201 }, () => ({
        agentId: 'selected-worker',
        runtime: 'codex' as const,
        readiness: 'ready' as const,
        reasons: [],
      }))
    );
    expect(
      JSON.parse((await f.tool.execute({}, executionContext())).content[0]!.text!)
    ).toMatchObject({
      code: 'result_too_large',
    });
    f.setCandidates([
      {
        agentId: 'selected-worker',
        runtime: 'codex',
        readiness: 'blocked',
        reasons: ['x'.repeat(65536)],
      },
    ]);
    expect(
      JSON.parse((await f.tool.execute({}, executionContext())).content[0]!.text!)
    ).toMatchObject({
      code: 'result_too_large',
    });
  } finally {
    await f.close();
  }
});
