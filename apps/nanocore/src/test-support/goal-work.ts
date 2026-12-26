import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { expect } from 'vitest';
import { ok, type Person, type Reply, startCore } from './core-process.js';
import { recordOf } from './goals.js';
import type { ModelProvider, ModelReply, ModelRequest } from './model-provider-stub.js';
import {
  eventually,
  openWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from './outside-host.js';
import { SUBMIT } from './worker-tools.js';

/** How long one step of a Goal with a Worker may take on a busy machine. */
export const patient = { timeout: 60_000 };

/** What the Coordinator sees in one answer of the model: the Goal, and what its Tools gave so far. */
export interface CoordinatorView {
  readonly record: ReturnType<typeof recordOf>;
  // biome-ignore lint/suspicious/noExplicitAny: Each case reads the documented fields of a result.
  readonly results: readonly any[];
}
export type CoordinatorScript = (view: CoordinatorView) => ModelReply | Promise<ModelReply>;

const call = (name: string, input: object): ModelReply => ({
  toolCalls: [{ name, arguments: input }],
});

/** The Tool of OpenKit that these Plans give, as Policy names it. */
export const toolResource = (
  workspaceId: string,
  toolName = SUBMIT,
  serverId = 'openkit-work'
) => ({
  kind: 'mcp-tool',
  workspaceId,
  serverId,
  toolName,
});

/** Proposes a Plan that gives one Agent the Tool with which it hands in a file. */
export function proposal(
  { goal, cards }: ReturnType<typeof recordOf>,
  over: { readonly agentId?: string; readonly notAfter?: string } = {}
) {
  const { goalId, workspaceId, intent, intentRevision, changeRevision } = goal;
  const container = { kind: 'goal', id: goalId, owner: { kind: 'workspace', workspaceId } };
  return {
    expectedRevision: changeRevision,
    commitment: {
      intentBasis: { revision: intentRevision, intent },
      cards: cards.map(({ cardId, revision, description, priority }: Record<string, unknown>) => ({
        cardId,
        revision,
        description,
        priority,
      })),
      permittedAdjustments: 'The order of the work',
      completionEvidence: ['The finished file'],
      boundaries: 'One file only',
    },
    goalDomain: {
      id: 'one-file',
      scope: {
        subjects: [{ kind: 'agent', id: over.agentId ?? WORKER_AGENT }],
        actions: ['tool.use'],
        resources: [{ kind: 'container', container }, toolResource(workspaceId)],
      },
      lifetime: { anchor: container, ...(over.notAfter ? { notAfter: over.notAfter } : {}) },
    },
  };
}

/** The words with which these Coordinators give work for the first card. */
export function dispatchFor(
  { goal, cards }: ReturnType<typeof recordOf>,
  objective: string,
  over: Record<string, unknown> = {},
  resources: readonly object[] = [toolResource(goal.workspaceId)]
) {
  return call('goal_task_dispatch', {
    cardId: cards[0].cardId,
    cardRevision: cards[0].revision,
    planVersionId: goal.activePlanVersionId,
    intentRevision: goal.intentRevision,
    agentId: WORKER_AGENT,
    request: {
      objective,
      acceptanceCriteria: ['The file is complete.'],
      contextRefs: [{ kind: 'thread', id: goal.threadId }],
      resources: resources.map((resource) => ({
        kind: 'policy',
        resource,
        reason: 'The Worker hands in the file with it.',
      })),
      expectedArtifacts: [],
      verification: [{ kind: 'manual', description: 'Read the file.' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Read it once.' },
      escalationConditions: [],
    },
    ...over,
  });
}

/** Hands in a result with one Item as evidence. */
export function handIn({ goal }: ReturnType<typeof recordOf>, itemId: string) {
  const { intent, intentRevision, activePlanVersionId: planVersionId } = goal;
  return call('goal_completion_accept', {
    candidate: {
      ...{ intent, intentRevision, planVersionId },
      evidence: [{ kind: 'item', id: itemId }],
      unresolvedWork: [],
      summary: 'The file is finished.',
    },
  });
}

/** Makes one card and proposes a Plan for it. Null once a Plan is active. */
export function planFirst({ record, results }: CoordinatorView): ModelReply | null {
  if (record.goal.activePlanVersionId !== null) return null;
  if (record.cards.length === 0)
    return results.length === 0
      ? call('goal_card_create', { description: 'Write the file', priority: 1 })
      : results.length === 1
        ? call('goal_plan_propose', proposal(results[0]))
        : { text: 'Proposed.' };
  return { text: 'The Plan waits.' };
}

const scripts = new Map<string, CoordinatorScript>();

/** Repeats a command that needs an idle Thread while the Coordinator has its Turn. */
export async function whenIdle<T extends { body: { code?: string } }>(
  run: () => Promise<T>
): Promise<T> {
  let answer = await run();
  while (answer.body?.code === 'thread_busy') {
    await setTimeout(50);
    answer = await run();
  }
  return answer;
}

/** Opens a Goal whose Coordinator follows a script, on a Core with a Host. A Worker runs until the case ends it. */
export async function openGoal(
  seed: WorkerSeed,
  provider: ModelProvider,
  script: CoordinatorScript,
  person: Person = seed.team.owner
) {
  const opened = await openWorkers(seed);
  const { host } = opened;
  let { core } = opened;
  const { workspaceId } = seed.team;
  host.worker = (turn) => turn.start();
  const others = provider.answer;
  provider.answer = (request: ModelRequest) => {
    const record = coordinatorRecord(request);
    const own = record && scripts.get(record.goal.goalId);
    return own ? own({ record, results: resultsOf(request) }) : others(request);
  };
  const as =
    ({ session }: Person) =>
    (name: string, input: object = {}, requestId = randomUUID()) =>
      core.call(name, { workspaceId, ...input }, session, requestId);
  const own = as(person);
  // The Coordinator starts at once, so its script has to be there before the Goal is.
  const requestId = randomUUID();
  const goalId = `g_${requestId}`;
  scripts.set(goalId, script);
  const { goal } = ok(await own('goal.create', { intent: 'Write one file' }, requestId));
  const address = { goalId, threadId: goal.threadId as string };
  const read = async () => ok(await own('goal.read', address));
  /** Waits until the Goal shows something. */
  const shows = async <T>(what: string, find: (view: Awaited<ReturnType<typeof read>>) => T) =>
    eventually(what, async () => find(await read()) || undefined, host) as Promise<NonNullable<T>>;
  return {
    core: () => core,
    /** Loses Core at once, or starts it again on the same Data Root. */
    crash: () => core.kill(),
    restart: async () => {
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    },
    host,
    address,
    workspaceId,
    person,
    as,
    call: own,
    read,
    shows,
    follow: (next: CoordinatorScript) => scripts.set(goalId, next),
    /** Decides the open request of one kind. */
    decide: async (operation: string, decision = 'granted') => {
      const { requestId: pendingRequestId } = await shows(operation, ({ requests }) =>
        requests.find(
          (request: { state: string; operation: string }) =>
            request.state === 'pending' && request.operation === operation
        )
      );
      return ok(await own(operation, { ...address, pendingRequestId, decision }));
    },
    /** The next Worker Turn of this Goal that the case has not seen. */
    worker: async (seen: readonly WorkerTurn[] = []): Promise<WorkerTurn> =>
      eventually(
        'the Worker of the Goal',
        async () => {
          const { tasks } = await read();
          const threads = tasks.map(({ threadId }: { threadId: string }) => threadId);
          return host.turns.find(
            (turn) => threads.includes(turn.lineage.threadId) && !seen.includes(turn)
          );
        },
        host
      ),
    turn: async (threadId: string, turnId: string) =>
      ok(await own('turn.read', { threadId, turnId })),
    items: async (threadId: string) => ok(await own('thread.items', { threadId })).items,
  };
}
export type OpenGoal = Awaited<ReturnType<typeof openGoal>>;

/** The Goal record in a request of a Coordinator, or null for the request of any other Agent. */
function coordinatorRecord(request: ModelRequest) {
  try {
    const record = recordOf(request);
    return record.goal ? record : null;
  } catch {
    return null;
  }
}

/** Everything that the Tools gave in this Turn, in order. */
function resultsOf({ body }: ModelRequest): unknown[] {
  return body.messages
    .filter(({ role }: { role: string }) => role === 'tool')
    .map(({ content }: { content: string | { text?: string }[] }) => {
      const text =
        typeof content === 'string' ? content : content.map(({ text = '' }) => text).join('');
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    });
}

/** Waits until one Turn of a Worker is over for a person who reads it. */
export const ended = (goal: OpenGoal, { lineage: { threadId, turnId } }: WorkerTurn) =>
  expect
    .poll(async () => (await goal.turn(threadId, turnId)).completedAt, patient)
    .not.toBeNull()
    .then(() => goal.turn(threadId, turnId));

/**
 * Confirms a cascade operation as the client of a person does: it reads what stops with the work,
 * and confirms that while the work runs. The Goal Coordinator can begin or end a Turn between the
 * preview and the confirmed call; Core then refuses with `cascade_confirmation_required` and changes
 * nothing, so the client proves that nothing changed and asks again, at most five times. Every other
 * refusal fails at once, and no assertion about the result is weaker: the caller still `ok(...)`s the
 * answer and tests its content.
 */
export async function confirmCascade(args: {
  /** The operation call of the harness, for example `goal.call`. */
  call: (name: string, input: object) => Promise<Reply>;
  /** The cascade operation to confirm. */
  operation: 'goal.cancel' | 'goal.card.cancel';
  /** The Goal address, with `cardId` for a Card. */
  address: Record<string, unknown>;
  /** What the operation itself takes: expectedRevision and reason. */
  input: Record<string, unknown>;
  /** Proves that the refusal changed nothing; throws when it did. */
  unchanged: () => Promise<void>;
}): Promise<Reply> {
  const { call, operation, address, input, unchanged } = args;
  for (let attempt = 1; ; attempt += 1) {
    const preview = ok(await call('work.cascade-preview', { ...address, action: operation })) as {
      confirmationRequired?: boolean;
      confirmationDigest?: string;
    };
    const reply = await call(operation, {
      ...address,
      ...input,
      ...(preview.confirmationRequired ? { confirmCascadeDigest: preview.confirmationDigest } : {}),
    });
    if (reply.status === 200) return reply;
    expect(
      reply.body?.code,
      `refusal of ${operation} that is not the staleness of one preview`
    ).toBe('cascade_confirmation_required');
    expect(attempt, `${operation} stayed stale through five previews`).toBeLessThan(5);
    await unchanged();
  }
}

/**
 * Asserts that a Goal view shows no sign of a cancel: no disposition, and not stopping.
 * `stopping` is optional on the wire and absent while unset, so a match on `null` would
 * demand a key that Core never sends.
 */
export function expectGoalNotCancelling(goal: { disposition: unknown; stopping?: unknown }): void {
  expect(goal.disposition).toBeNull();
  expect(goal.stopping ?? null).toBeNull();
}
