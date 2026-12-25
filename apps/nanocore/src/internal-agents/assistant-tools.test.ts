import { describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { createAssistantTools } from './assistant-tools.js';

/** Collects what the Tools ask Core to run. */
function arrange(privateConversation: boolean, answer: () => unknown = () => ({ ok: true })) {
  const calls: { id: string; value: Record<string, unknown> }[] = [];
  const { tools } = createAssistantTools({
    workspaceId: 'ws_own',
    threadId: 'th_conversation',
    turnId: 'tu_own',
    privateConversation,
    async invoke(id, value) {
      calls.push({ id, value: value as Record<string, unknown> });
      return answer();
    },
  });
  const run = (name: string, value: unknown, toolOccurrence = 1) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`The conversation offers no Tool ${name}.`);
    return tool.execute(value, {
      signal: new AbortController().signal,
      toolOccurrence,
    } as Parameters<typeof tool.execute>[1]);
  };
  return { calls, run, names: tools.map((tool) => tool.name) };
}

describe('Tools of the Personal Assistant', () => {
  it('offers personal Memory only in the private conversation of a person', () => {
    expect(arrange(true).names).toEqual(expect.arrayContaining(['memory.ask', 'memory.tell']));
    expect(arrange(false).names.filter((name) => name.startsWith('memory.'))).toEqual([]);
    expect(arrange(false).names).toContain('knowledge.ask');
  });

  it('offers to give Knowledge to the Workspace only where the Workspace can read along', () => {
    expect(arrange(true).names).not.toContain('knowledge.tell');
    expect(arrange(false).names).toContain('knowledge.tell');
  });

  it('refuses a Workspace that the model names itself', async () => {
    const { calls, run } = arrange(true);
    const result = await run('workspace.dashboard', { workspaceId: 'ws_other' });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
    expect((await run('workspace.dashboard', {})).isError).toBe(false);
    expect(calls).toMatchObject([{ id: 'workspace.dashboard', value: { workspaceId: 'ws_own' } }]);
  });

  it('changes the Goal that the model selects, and names the conversation nowhere in it', async () => {
    const { calls, run } = arrange(false);
    const goalThread = 'th_00000000-0000-7000-8000-000000000001';
    const card = { goalId: 'goal-1', cardId: 'card-1', expectedRevision: 2, reason: 'Done.' };
    const cancelled = await run('goal.card.cancel', { ...card, targetThreadId: goalThread });
    expect(cancelled.isError).toBe(false);
    const { requestId, ...value } = calls[0]!.value;
    expect(value).toEqual({ ...card, workspaceId: 'ws_own', threadId: goalThread });
    expect(requestId).toEqual(expect.any(String));
    // Without a target there is nothing to change; the conversation is not used in its place.
    expect((await run('goal.card.cancel', card)).isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('gives each accepted call its own command identity, and the same call the same one', async () => {
    const { calls, run } = arrange(true);
    const create = { name: 'Release notes' };
    expect((await run('workspace.create', create, 1)).isError).toBe(false);
    await run('workspace.create', create, 1);
    await run('workspace.create', create, 2);
    const [one, again, two] = calls.map((call) => call.value.requestId);
    expect(again).toBe(one);
    expect(two).not.toBe(one);
  });

  it('shows the model a refusal by its code, and never a result that holds a credential', async () => {
    const refused = arrange(true, () => {
      throw new OperationError('workspace_frozen', 'Internal detail', 409);
    });
    const refusal = await refused.run('workspace.dashboard', {});
    expect(refusal.isError).toBe(true);
    expect(JSON.stringify(refusal.content)).toContain('workspace_frozen');
    expect(JSON.stringify(refusal.content)).not.toContain('Internal detail');

    const secret = `sk-${'a1B2'.repeat(12)}`;
    const leaked = await arrange(true, () => ({ note: `Bearer ${secret}` })).run(
      'workspace.dashboard',
      {}
    );
    expect(leaked.isError).toBe(true);
    expect(JSON.stringify(leaked.content)).not.toContain(secret);
  });
});
