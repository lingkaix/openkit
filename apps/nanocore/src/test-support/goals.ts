import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { disposeCores, ok, startCore } from './core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
} from './model-provider-stub.js';
import { copyTeam } from './stopped-team.js';

const providers: Awaited<ReturnType<typeof startModelProvider>>[] = [];
/** Ends the Cores and the models that these arrangements started. */
export async function disposeGoals() {
  await disposeCores();
  for (const provider of providers) await provider.close();
}

/** The Goal record that a new Turn of the Coordinator starts from. */
export const recordOf = ({ body }: ModelRequest) => {
  const last = body.messages.findLast(({ role }: { role: string }) => role === 'user');
  return JSON.parse(last.content.map(({ text }: { text: string }) => text).join(''));
};

/** A Core whose Goals have a model, and one Workspace of a person. */
export async function arrangeGoals(answer: (request: ModelRequest) => ModelReply) {
  const team = await copyTeam();
  const provider = await startModelProvider(answer);
  providers.push(provider);
  const { workspaceId, dataRoot, owner } = team;
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  let core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
  const call = (name: string, input: object, requestId = randomUUID(), session = owner.session) =>
    core.call(name, { workspaceId, ...input }, session, requestId);
  const goalOf = async (intent = 'Publish one field guide') => {
    const { goal } = ok(
      await call('goal.create', { intent, completionEvidence: ['The published guide'] })
    );
    const address = { threadId: goal.threadId, goalId: goal.goalId };
    return {
      address,
      read: async () => ok(await call('goal.read', address)),
      items: async () => ok(await call('thread.items', { threadId: goal.threadId })).items,
    };
  };
  return {
    ...team,
    provider,
    call,
    goalOf,
    restart: async () => {
      await core.kill();
      core = await start();
    },
  };
}

/** A preview of one board change, with no authority to run a Worker. */
export const mapChange = {
  summary: 'Add the local map',
  operations: [{ op: 'card.create', description: 'Draw maps', disposition: 'selected' }],
};

/** How long a check waits for the work of a Coordinator. */
export const patient = { timeout: 20_000 };

/** A Coordinator discloses missing evidence after an incomplete submission is refused. */
export async function arrangeGoalResult() {
  const refusals: unknown[] = [];
  const arranged = await arrangeGoals((request) => {
    const { goal } = recordOf(request);
    const last = lastToolResult(request) as { readonly code?: string } | undefined;
    if (last?.code) refusals.push(last.code);
    if (last && !last.code) return { text: 'Handed in.' };
    const candidate = {
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      evidence: [],
      unresolvedWork: last ? ['The published guide'] : [],
      summary: 'The guide is written.',
    };
    return { toolCalls: [{ name: 'goal_completion_accept', arguments: { candidate } }] };
  });
  const { call, goalOf, provider } = arranged;
  const { address, read, items } = await goalOf();
  const openRequest = async (operation: string) =>
    (await read()).requests.find(
      (request: { state: string; operation: string }) =>
        request.state === 'pending' && request.operation === operation
    );
  const decide = (
    operation: string,
    pendingRequestId: string,
    decision = 'granted',
    session = arranged.owner.session
  ) => call(operation, { ...address, pendingRequestId, decision }, randomUUID(), session);
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in.');
  provider.answer = () => ({ text: 'Late answer', hold: true });
  const result = await openRequest('goal.completion.accept');
  return { ...arranged, address, read, items, openRequest, decide, result, refusals };
}
