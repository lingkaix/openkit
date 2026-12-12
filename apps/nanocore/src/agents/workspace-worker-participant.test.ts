import { expect, it, vi } from 'vitest';
import { ProviderRegistry } from '../providers/registry.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createS5LiveCoreFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

it('projects the occupied Worker and removes it after physical deletion', async () => {
  const cleanups: Array<() => Promise<void>> = [];
  const workspaceId = DEMO_WORKSPACE_ID;
  try {
    const providerRegistry = new ProviderRegistry([
      {
        defaultModel: 'openai/gpt-5.2',
        displayName: 'Worker inventory fixture',
        id: 'agent-openrouter',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]);
    const live = await createS5LiveCoreFixture((cleanup) => cleanups.push(cleanup), 'worker-list', {
      registerMembership: (coreDb) =>
        recordWorkspaceOwnerMembership({ coreDb, ownerUserId: FIXTURE_LOCAL_USER_ID, workspaceId }),
      providerRegistry,
    });
    const workers = async () => {
      const response = await live.app.request(
        ...operationRequest('worker.list', { workspaceId }, { method: 'POST' })
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { items: unknown[] }).items;
    };
    expect(await workers()).toEqual([]);
    const requestId = '019af588-0201-7000-8000-000000000001';
    const input = 'Check Worker occupancy';
    const turnId = await live.startTask(requestId, input);
    const turn = live.native.executionFor(turnId);
    await turn.launched.promise;
    const resident = {
      threadId: DEMO_THREAD_ID,
      agentId: live.setup.manifest.id,
      participantState: 'claimed',
    };
    try {
      const inventory = await workers();
      expect(inventory).toMatchObject([{ ...resident, turnOccupied: true }]);
      expect(inventory[0]).not.toHaveProperty('status');
      expect(inventory[0]).not.toHaveProperty('agentSessionId');
    } finally {
      turn.completion.resolve();
      await turn.execution;
    }
    await vi.waitFor(() => expect(live.readOpenAttempts()).toEqual([]), { timeout: 10000 });
    expect(live.native.effects.map((x) => x.kind)).toContain('sandbox.delete');
    expect(await workers()).toEqual([]);
    const replay = await live.app.request(
      ...operationRequest(
        'task.start',
        { workspaceId, threadId: DEMO_THREAD_ID },
        { body: JSON.stringify({ requestId, input }) }
      )
    );
    const result = (await replay.json()) as { turn: unknown };
    expect(result).toMatchObject({ turn: { id: turnId, status: 'completed' } });
    expect(result.turn).not.toHaveProperty('agentSessionId');
    expect(live.native.effects.filter((effect) => effect.kind === 'sandbox.create')).toHaveLength(
      1
    );
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 60000);
