import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { copyRoot, disposeCores, ok, seedTeam, startCore } from './core-process.js';
import {
  lastToolResult,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from './model-provider-stub.js';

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

let stoppedTeam: ReturnType<typeof seedTeam> | undefined;

/** Seed one stopped Team on first use in this file. Each case changes its own copy. */
export async function copyGoalTeam() {
  stoppedTeam ??= seedTeam();
  const team = await stoppedTeam;
  return { ...team, dataRoot: await copyRoot(team.dataRoot) };
}

/** A Core whose Goals have a model, and one Workspace of a person. */
export async function arrangeGoals(answer: (request: ModelRequest) => ModelReply) {
  const team = await copyGoalTeam();
  const provider = await startModelProvider(answer);
  providers.push(provider);
  await useModelProvider(team.dataRoot, provider);
  const { workspaceId, dataRoot, owner } = team;
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  let core = await start();
  const call = (name: string, input: object, requestId = randomUUID(), session = owner.session) =>
    core.call(name, { workspaceId, ...input }, session, requestId);
  const goalOf = async (intent = 'Publish one field guide') => {
    const { goal } = ok(await call('goal.create', { intent }));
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

/** Proposes one Plan for exactly the Goal that the record shows. */
export function planFor(record: ReturnType<typeof recordOf>, boundaries = 'Local walks only') {
  const { goalId, workspaceId, intent, intentRevision, changeRevision } = record.goal;
  const container = { kind: 'goal', id: goalId, owner: { kind: 'workspace', workspaceId } };
  return {
    name: 'goal_plan_propose',
    arguments: {
      expectedRevision: changeRevision,
      commitment: {
        intentBasis: { revision: intentRevision, intent },
        cards: [],
        permittedAdjustments: 'The order of the walks',
        completionEvidence: ['The published guide'],
        boundaries,
      },
      goalDomain: {
        id: 'field-guide',
        scope: {
          subjects: [{ kind: 'agent', id: 'local-worker' }],
          actions: ['knowledge.read'],
          resources: [{ kind: 'container', container }],
        },
        lifetime: { anchor: container },
      },
    },
  };
}

/** How long a check waits for the work of a Coordinator. */
export const patient = { timeout: 20_000 };

/** A Goal with an approved Plan, whose Coordinator has handed in one result without evidence. */
export async function arrangeGoalResult() {
  const refusals: unknown[] = [];
  const arranged = await arrangeGoals((request) => {
    const { goal } = recordOf(request);
    const last = lastToolResult(request) as { readonly code?: string } | undefined;
    if (goal.activePlanVersionId === null)
      return last ? { text: 'Proposed.' } : { toolCalls: [planFor(recordOf(request))] };
    if (last?.code) refusals.push(last.code);
    if (last && !last.code) return { text: 'Handed in.' };
    const candidate = {
      intent: goal.intent,
      intentRevision: goal.intentRevision,
      planVersionId: goal.activePlanVersionId,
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
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Proposed.');
  const plan = await openRequest('goal.plan.approve');
  ok(await decide('goal.plan.approve', plan.requestId));
  await expect.poll(async () => (await items()).at(-1)?.text, patient).toBe('Handed in.');
  provider.answer = () => ({ text: 'Late answer', hold: true });
  /** A person proposes a newer Plan. */
  const proposePlan = async () => {
    const { goal } = await read();
    const { arguments: proposal } = planFor({ goal }, 'Day walks only');
    ok(await call('goal.plan.propose', { ...address, ...proposal }));
    return openRequest('goal.plan.approve');
  };
  const result = await openRequest('goal.completion.accept');
  return { ...arranged, address, read, items, openRequest, decide, proposePlan, result, refusals };
}
