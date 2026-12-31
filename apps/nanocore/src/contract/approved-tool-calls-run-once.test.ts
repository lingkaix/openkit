// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BirdApp } from '../test-support/app-actions.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  disposeCores,
  MOVABLE_CLOCK,
  ok,
  openSession,
  type Person,
  type Reply,
  readStandingConfig,
  removeMember,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  confirmCascade,
  dispatchFor,
  ended,
  expectGoalNotCancelling,
  type OpenGoal,
  openGoal,
  toolResource,
  workerDelegation,
} from '../test-support/goal-work.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  restart,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { sharedWorkers } from '../test-support/worker-tools.js';

/** The tool server of the team. It counts what reaches it. */
let upstream: McpHttpStub;
/** Every call that reached the tool server, with its arguments. */
const received: { readonly name: string; readonly arguments: { readonly message: string } }[] = [];
/** Sees each of these calls first, and can hold the answer to it. */
let onReceived: (() => void | Promise<void>) | undefined;
/** Holds the answer to the first request of a new connection to the tool server. */
let beforeConnection: (() => Promise<void>) | undefined;

let provider: ModelProvider;
let seed: WorkerSeed;
/** An App of the Workspace, and what a call of its Action names. */
let birds: BirdApp;
let countBirds: Readonly<Record<string, unknown>>;

/** One Tool that a Worker can call, and what everybody can see of its effect. */
interface GovernedTool {
  readonly server: string;
  readonly name: string;
  readonly input: (turn: WorkerTurn, mark: string) => Readonly<Record<string, unknown>>;
  /** What the calls with this mark have done so far. */
  readonly effects: (core: Core, person: Person, mark: string) => Promise<unknown[]>;
  /** What one call with this mark does. */
  readonly effect: (mark: string) => unknown;
}

const TOOLS: readonly [
  readonly [string, GovernedTool],
  readonly [string, GovernedTool],
  readonly [string, GovernedTool],
] = [
  [
    'hands in a file',
    {
      server: 'openkit-work',
      name: 'work_artifact_submit',
      input: (turn, mark) => ({
        requestId: mark,
        path: `/openkit/sessions/${turn.lineage.launchId}/outputs/report.md`,
        kind: 'report',
        title: mark,
        mediaType: 'text/markdown',
      }),
      effects: async (core, { session }, mark) => {
        const { workspaceId } = seed.team;
        const { items } = ok(await core.call('artifact.list', { workspaceId }, session));
        return items
          .filter(({ title }: { title: string }) => title === mark)
          .map(({ kind, title }: { kind: string; title: string }) => ({ kind, title }));
      },
      effect: (mark) => ({ kind: 'report', title: mark }),
    },
  ],
  [
    'reaches a tool server of the team',
    {
      server: 'team-tool',
      name: 'echo',
      input: (_turn, mark) => ({ message: mark }),
      effects: async (_core, _person, mark) =>
        received.filter(({ arguments: { message } }) => message === mark),
      effect: (mark) => ({ name: 'echo', arguments: { message: mark } }),
    },
  ],
  [
    'adds an entry to an App',
    {
      server: 'openkit-generative',
      name: 'action_call',
      input: (_turn, mark) => ({ ...countBirds, arguments: { kind: mark } }),
      effects: async (core, _person, mark) =>
        (await birds.in(core).records())
          .map(({ data }) => data.kind)
          .filter((kind) => kind === mark),
      effect: (mark) => mark,
    },
  ],
];

/** Adds rules of an administrator for the Tools of this file to the Policy of the server. */
async function rule(core: Core, effect: 'require_approval' | 'prohibit'): Promise<void> {
  const { workspaceId, administrator, owner, member } = seed.team;
  const human = ({ userId: id }: Person) => ({ kind: 'human', id });
  const anchor = { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId };
  const statement = {
    id: `${effect}-tools`,
    kind: 'permission',
    state: 'active',
    effect,
    grant: { kind: 'ordinary' },
    author: human(administrator),
    authority: { kind: 'human', userId: administrator.userId },
    authoredAt: '2026-12-22T00:00:00.000Z',
    scope: {
      subjects: [human(owner), human(member)],
      actions: ['tool.use'],
      resources: TOOLS.map(([, { server: serverId, name: toolName }]) => ({
        kind: 'mcp-tool',
        workspaceId,
        serverId,
        toolName,
      })),
    },
    lifetime: { anchor },
  };
  await writePolicy(core, statement);
}

/** An administrator turns off everything that Workers reach through the Tools of Core. */
function turnWorkerToolsOff(core: Core): Promise<void> {
  const { administrator } = seed.team;
  const server = { owner: { kind: 'server' }, kind: 'server', id: 'server' };
  const group = { owner: server.owner, kind: 'route-group-switch', id: 'worker-mcp' };
  return writePolicy(core, {
    id: 'worker-tools-off',
    kind: 'permission',
    state: 'active',
    effect: 'prohibit',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: administrator.userId },
    authority: { kind: 'human', userId: administrator.userId },
    authoredAt: '2026-12-22T00:00:00.000Z',
    scope: {
      subjects: [{ kind: 'human', id: administrator.userId }],
      actions: ['workspace.configure'],
      resources: [{ kind: 'container', container: group }],
    },
    lifetime: { anchor: server },
  });
}

/** Adds one statement to the Policy of a running server, with the steps of an administrator. */
async function writePolicy(core: Core, statement: object): Promise<void> {
  const { administrator } = seed.team;
  const proposal = await eventually('the end of a backup that Core takes by itself', () =>
    proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    })).catch((error) => {
      if (!String(error).includes('workspace_frozen')) throw error;
      return undefined;
    })
  );
  ok(await core.call('administration.configuration-apply', proposal, administrator.session));
}

/** Registers the tool server in the Workspace, and gives it to the agent whose Workers run here. */
async function supplyTool(core: Core): Promise<void> {
  const { workspaceId, administrator } = seed.team;
  const operator = await openOperator(core, administrator);
  const { mcpId, readSet } = await registerTool(
    core,
    operator,
    { kind: 'workspace', workspaceId },
    upstream.url
  );
  const { items } = ok(await core.call('catalog.mcp-list', { workspaceId }, operator));
  const registered = items.find(({ id }: { id: string }) => id === mcpId);
  const binding = {
    workspaceId,
    mcpId,
    expectedReadSet: readSet,
    bindingRevision: registered.bindingRevision,
    allowedTools: ['echo'],
    enabled: true,
    schemaPolicy: 'tracking',
    timeoutMs: 30_000,
  };
  ok(await core.call('catalog.mcp-binding', binding, operator));
}

beforeAll(async () => {
  upstream = await createMcpHttpStub({
    beforeInitialize: async () => await beforeConnection?.(),
    recordEffect: (call) => {
      received.push(call as (typeof received)[number]);
      return onReceived?.();
    },
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { dataRoot } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await supplyTool(core);
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, seed.team.administrator.session, agentKey);
  if (!currentAgent.currentRevisionId || !currentAgent.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  await applyStandingConfig(
    core,
    seed.team.administrator.session,
    agentKey,
    { ...currentAgent.document, mcp: [{ id: 'team-tool' }] },
    currentAgent,
    'Attach team-tool MCP server to Worker Agent for approval test.'
  );
  const { workspaceId, owner } = seed.team;
  birds = await BirdApp.create(core, workspaceId, owner);
  const wanted = { workspaceId, query: 'birds', limit: 5 };
  const { items } = ok(await core.call('action.search', wanted, owner.session));
  const [{ key, version, bindingRevision }] = items;
  countBirds = { key, version, bindingRevision };
  await rule(core, 'require_approval');
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

/** Core with its Host for every case that changes nothing which another case needs. */
const shared = sharedWorkers(
  () => seed,
  (from) => openWorkers(from, undefined, MOVABLE_CLOCK)
);
type Deployment = ReturnType<typeof shared.opened>;

const threadItems = async (
  core: Core,
  { workspaceId, threadId }: WorkerTask,
  { session }: Person
) => ok(await core.call('thread.items', { workspaceId, threadId }, session)).items;

/** The requests for approval that a person sees in the Thread of a Task. */
async function requestsIn(core: Core, task: WorkerTask, person: Person): Promise<string[]> {
  return (await threadItems(core, task, person))
    .filter(({ type }: { type: string }) => type === 'approval-request')
    .map(({ approvalRequestId }: { approvalRequestId: string }) => approvalRequestId);
}

function decide(
  core: Core,
  task: WorkerTask,
  approvalRequestId: string,
  { session }: Person,
  decision: 'granted' | 'denied',
  requestId: string = randomUUID()
) {
  const input = { ...task, approvalRequestId, decision, requestId };
  return core.call('approval.respond', input, session, requestId);
}

/** The Threads that have had their first Worker. */
const begun = new Set<string>();

/** The first Worker of each Thread runs until its case ends it. Each later one ends at once. */
function giveWork(host: OutsideHost): void {
  host.exported = (path, turn) =>
    path.endsWith('report.md') ? Buffer.from('Report') : turn.transcript(path);
  host.worker = (turn) => {
    const { threadId } = turn.lineage;
    if (begun.has(threadId)) return completeTurn(turn);
    begun.add(threadId);
    return turn.start();
  };
}

/** A person starts a Worker in a new Thread, with a sign-in of their own when the case names one. */
async function startWorker({ core, host }: Deployment, person: Person, session = person.session) {
  giveWork(host);
  const task = await startTask(core, seed.team.workspaceId, { ...person, session });
  if (core === shared.opened().core) shared.endWithCase(task, person);
  return { core, host, person, task, turn: await workerTurn(host, task) };
}

/** Lets a Worker call one Tool, which a person has to approve. */
async function waitingCall(
  { core, person, task, turn, ...rest }: Awaited<ReturnType<typeof startWorker>>,
  tool: GovernedTool
) {
  const mark = randomUUID();
  const before = await requestsIn(core, task, person);
  // An agent reads which Tools it has before it calls one.
  accepted(await turn.tools(tool.server));
  /** The Worker calls the Tool. The same `id` repeats a call, as after an answer that got lost. */
  const call = async (id: string, arguments_ = tool.input(turn, mark)) => {
    const reply = await turn.tool(tool.server, tool.name, arguments_, id);
    accepted(reply);
    return reply;
  };
  const id = randomUUID();
  const { text } = await call(id);
  const [approvalRequestId, ...more] = (await requestsIn(core, task, person)).filter(
    (request) => !before.includes(request)
  );
  if (!approvalRequestId || more.length)
    throw new Error(`The call raised no request, or several. The Worker was told: ${text}`);
  const seen = (now = core) => tool.effects(now, seed.team.owner, mark);
  expect(await seen()).toEqual([]);
  const repeat = () => call(id);
  return { ...rest, core, person, task, turn, mark, call, repeat, seen, approvalRequestId };
}

/** The same call when the Turn of its Worker is over and still nobody has decided. */
async function callOfEndedTurn(
  opened: Deployment,
  tool: GovernedTool,
  person: Person,
  session?: Caller
) {
  const waiting = await waitingCall(await startWorker(opened, person, session), tool);
  accepted(await waiting.turn.finish());
  const { status } = await endOfTask(waiting.core, waiting.host, waiting.task, person);
  expect(status).toBe('completed');
  return waiting;
}

/** The Turn after the one that asked, which learns what became of the call. */
const nextTurn = ({ host, task }: { host: OutsideHost; task: WorkerTask }) =>
  eventually(
    'the Turn that learns the result',
    async () =>
      host.turns.find(
        ({ lineage }) => lineage.threadId === task.threadId && lineage.turnId !== task.turnId
      ),
    host
  );

/** What a person reads in the Thread about one approved call of a Tool. */
interface Outcome {
  readonly status: string;
  readonly error: string | null;
}

const RAN: Outcome = { status: 'completed', error: null };
const failed = (error: string): Outcome => ({ status: 'failed', error });

const outcomes = async (core: Core, task: WorkerTask, person: Person): Promise<Outcome[]> =>
  (await threadItems(core, task, person))
    .filter(({ type }: { type: string }) => type === 'tool-call')
    .map(({ status, error }: Outcome) => ({ status, error }));

const DECIDED = 'pending_request_already_decided';
const TOOL_PROHIBITED =
  'The approved call did not run. The rules or current delegation do not allow this Tool any more.';
const NO_ACCESS = 'The approved call did not run. The access that it needs is gone.';

/** The second decision about one request, which Core refuses and which changes nothing. */
function expectRefused(reply: Reply): void {
  expect(reply.status, reply.raw).toBe(409);
  expect(reply.body.code).toBe(DECIDED);
}

const [[, HAND_IN], [, TEAM_TOOL], [, APP_ACTION]] = TOOLS;

describe.each(TOOLS)('a Tool call that %s and needs approval', (_what, tool) => {
  it('runs once for a member who does not own the Workspace', async () => {
    // A-PRT-73, A-POL-104
    const { member } = seed.team;
    const waiting = await waitingCall(await startWorker(shared.opened(), member), tool);
    const { core, task, mark, repeat, seen, approvalRequestId } = waiting;
    const requestId = randomUUID();
    ok(await decide(core, task, approvalRequestId, member, 'granted', requestId));
    const once = [tool.effect(mark)];
    expect(await seen()).toEqual(once);

    ok(await decide(core, task, approvalRequestId, member, 'granted', requestId));
    await repeat();
    expect(await seen()).toEqual(once);
  });
});

describe('a call of any Tool that needs approval', () => {
  /** One call of each Tool by a Worker at work, and one of a Turn that is over. */
  async function callsOf(person: Person) {
    const opened = await openWorkers(seed);
    const late = await callOfEndedTurn(opened, APP_ACTION, person);
    const worker = await startWorker(opened, person);
    const calls = [];
    for (const tool of [HAND_IN, TEAM_TOOL, APP_ACTION])
      calls.push(await waitingCall(worker, tool));
    return { ...opened, worker, late, calls };
  }

  type Calls = Awaited<ReturnType<typeof callsOf>>;

  /** Approves each call. None runs, and the person reads why when the Turn that asked is over. */
  async function noneRuns({ core, worker, calls, late }: Calls, why: string) {
    for (const { task, person, approvalRequestId, seen } of calls) {
      ok(await decide(core, task, approvalRequestId, person, 'granted'));
      expect(await seen()).toEqual([]);
    }
    accepted(await worker.turn.finish());
    await readsWhy(late, why);
  }

  it('does not run when an administrator prohibited the Tool before the decision', async () => {
    // A-PRT-73, A-POL-104, A-MED-27
    const waiting = await callsOf(seed.team.owner);
    await rule(waiting.core, 'prohibit');
    await noneRuns(waiting, TOOL_PROHIBITED);
  });

  it('does not run when an administrator turned the Tools of Workers off before the decision', async () => {
    // A-MED-27, A-POL-104
    const waiting = await callsOf(seed.team.owner);
    await turnWorkerToolsOff(waiting.core);
    await noneRuns(
      waiting,
      'The approved call did not run. An administrator turned off the use of this Tool.'
    );
  });

  it('does not run when the person of the Worker left the Workspace before the decision', async () => {
    // A-PRT-73, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, calls, late } = await callsOf(member);
    await removeMember(core, workspaceId, owner, member);
    for (const { task, approvalRequestId, seen } of [...calls, late]) {
      expectRefused(await decide(core, task, approvalRequestId, administrator, 'granted'));
      expect(await seen()).toEqual([]);
    }
    expect(await birds.in(core).records()).toEqual([]);
  });
});

/** In a deployment of its own: approves an App call of an ended Turn that must not run, and reads why as its person and as its next Turn. */
async function readsWhy(call: Awaited<ReturnType<typeof callOfEndedTurn>>, why: string) {
  const { core, task, person, approvalRequestId } = call;
  ok(await decide(core, task, approvalRequestId, person, 'granted'));
  expect((await nextTurn(call)).input).toContain('"disposition":"execution-error"');
  expect(await outcomes(core, task, person)).toEqual([failed(why)]);
  // Every entry of the App, also one that the call did not ask for.
  expect(await birds.in(core).records()).toEqual([]);
}

// `storage/worker-tools.test.ts` and `runtime/openkit-generative-tools.contract.test.ts` prove the same for a call that hands in a file.
describe('a Tool call that reaches a tool server of the team and needs approval', () => {
  it('waits for the responsible person, and then runs once with exactly what the Worker asked for', async () => {
    // A-PRT-73, A-PRT-74
    const { owner, member } = seed.team;
    const earlier = received.length;
    /** Everything that reached the tool server in this case, whatever its arguments. */
    const seen = () => received.slice(earlier);
    const waiting = await waitingCall(await startWorker(await openWorkers(seed), owner), TEAM_TOOL);
    const { core, host, task, turn, mark, call, repeat, approvalRequestId } = waiting;
    await repeat();
    const refused = await decide(core, task, approvalRequestId, member, 'granted');
    expect(refused.status, refused.raw).toBe(403);
    expect(seen()).toEqual([]);

    const requestId = randomUUID();
    ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
    const once = [TEAM_TOOL.effect(mark)];
    expect(seen()).toEqual(once);

    // Neither a repeated decision nor a repeated call runs it again.
    ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
    expectRefused(await decide(core, task, approvalRequestId, owner, 'granted'));
    await repeat();
    expect(seen()).toEqual(once);

    // The decision covers this call and no other.
    await call('second', TEAM_TOOL.input(turn, randomUUID()));
    expect(await requestsIn(core, task, owner)).toHaveLength(2);
    expect(seen()).toEqual(once);

    await core.kill();
    const later = await restart(core, { host });
    ok(await decide(later, task, approvalRequestId, owner, 'granted', requestId));
    expect(seen()).toEqual(once);
  });

  it('never runs after a refusal', async () => {
    // A-PRT-73
    const { owner } = seed.team;
    const waiting = await waitingCall(await startWorker(await openWorkers(seed), owner), TEAM_TOOL);
    const { core, host, task, repeat, seen, approvalRequestId } = waiting;
    ok(await decide(core, task, approvalRequestId, owner, 'denied'));
    expectRefused(await decide(core, task, approvalRequestId, owner, 'granted'));
    await repeat();
    expect(await seen()).toEqual([]);

    await core.kill();
    const later = await restart(core, { host });
    expectRefused(await decide(later, task, approvalRequestId, owner, 'granted'));
    expect(await seen(later)).toEqual([]);
  });

  it.each(TOOLS.slice(1))(
    'runs once when it %s and is approved after the Turn that asked has ended, and a later Turn learns the result',
    async (_what, tool) => {
      // A-PRT-73, A-POL-104
      const { owner } = seed.team;
      const waiting = await callOfEndedTurn(shared.opened(), tool, owner);
      const { core, task, mark, seen, approvalRequestId } = waiting;
      const requestId = randomUUID();
      ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
      ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
      const { input } = await nextTurn(waiting);
      expect(input).toContain(mark);
      expect(input).toContain('"disposition":"approved-executed"');
      expect(await seen()).toEqual([tool.effect(mark)]);
    }
  );

  it('does not run when the person of the Worker leaves the Workspace after the approval and before the call', async () => {
    // A-PRT-73, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const opened = await openWorkers(seed);
    const { core, task, seen, approvalRequestId } = await callOfEndedTurn(
      opened,
      TEAM_TOOL,
      member
    );
    await core.stop();
    // A new process has to connect to the tool server before it sends the approved call.
    const later = await restart(core);
    let letAnswer = () => {};
    const connects = new Promise<void>((started) => {
      beforeConnection = () =>
        new Promise((resolve) => {
          letAnswer = resolve;
          started();
        });
    });
    const decision = decide(later, task, approvalRequestId, administrator, 'granted');
    try {
      await connects;
      await removeMember(later, workspaceId, owner, member);
    } finally {
      // The tool server also serves the cases after this one.
      beforeConnection = undefined;
      letAnswer();
    }
    expect((await decision).status).toBe(200);
    expect(await seen(later)).toEqual([]);
  });

  it('is never sent again when the process ends while the tool server works on it', async () => {
    // A-PRT-73
    const { owner } = seed.team;
    const waiting = await waitingCall(await startWorker(await openWorkers(seed), owner), TEAM_TOOL);
    const { core, host, task, mark, seen, approvalRequestId } = waiting;
    const requestId = randomUUID();
    let answer = () => {};
    const reached = new Promise<void>((resolve) => {
      onReceived = () => {
        resolve();
        return new Promise((answered) => {
          answer = answered;
        });
      };
    });
    const decision = decide(core, task, approvalRequestId, owner, 'granted', requestId).catch(
      () => undefined
    );
    try {
      await reached;
      await core.kill();
    } finally {
      // The tool server also serves the cases after this one.
      onReceived = undefined;
      answer();
    }
    expect(await decision).toBeUndefined();
    const later = await restart(core, { host });
    expect(await outcomes(later, task, owner)).toEqual([
      failed('It is not known whether the approved call took effect.'),
    ]);
    ok(await decide(later, task, approvalRequestId, owner, 'granted', requestId));
    expectRefused(await decide(later, task, approvalRequestId, owner, 'granted'));
    expect(await seen(later)).toEqual([TEAM_TOOL.effect(mark)]);
  });
});

it.each(TOOLS.slice(1))(
  'does not run a Tool call that %s when a person stopped its Turn before the approval',
  async (_what, tool) => {
    // A-POL-104
    const { owner } = seed.team;
    const waiting = await waitingCall(await startWorker(shared.opened(), owner), tool);
    const { core, host, task, seen, approvalRequestId } = waiting;
    ok(await core.call('turn.interrupt', { ...task }, owner.session));
    await eventually(
      'the order to stop the Worker',
      async () =>
        host.commands.find(
          ({ operation, body }) => operation === 'turn.interrupt' && body?.turnId === task.turnId
        ),
      host
    );
    // This Worker does not end when it is asked to. Core ends it after half a minute.
    await core.passTime(31_000);
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    expectRefused(await decide(core, task, approvalRequestId, owner, 'granted'));
    expect(await seen()).toEqual([]);
  }
);

const ACTION_TOOL = (workspaceId: string) =>
  toolResource(workspaceId, 'action_call', 'openkit-generative');

/** Reissue the same human command with or without the Action Tool. */
async function replaceDelegation(goal: OpenGoal, withAction: boolean) {
  const { workspaceId, address } = goal;
  const { intent, intentRevision } = (await goal.read()).goal;
  const resources = [toolResource(workspaceId)];
  if (withAction) resources.push(ACTION_TOOL(workspaceId));
  ok(
    await goal.call('goal.intent.revise', {
      ...address,
      intent,
      expectedRevision: intentRevision,
      delegation: workerDelegation(workspaceId, address.goalId, { resources }),
    })
  );
}

describe('a call that adds an entry to an App and is approved after its Turn', () => {
  /** Prohibits one thing that people may do in the Workspace, or lets it wait for an approval. */
  const actionRule = (core: Core, effect: 'require_approval' | 'prohibit') => {
    const { workspaceId, administrator, owner } = seed.team;
    const anchor = {
      owner: { kind: 'workspace', workspaceId },
      kind: 'workspace',
      id: workspaceId,
    };
    return writePolicy(core, {
      id: `${effect}-actions`,
      kind: 'permission',
      state: 'active',
      effect,
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-22T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['action.execute'],
        resources: [{ kind: 'container', container: anchor }],
      },
      lifetime: { anchor },
    });
  };

  it.each<readonly [string, string, (core: Core) => Promise<void>]>([
    ['a rule prohibited Actions', NO_ACCESS, (core) => actionRule(core, 'prohibit')],
    [
      'a rule let Actions wait for an approval',
      'The approved call did not run. The rules about Actions have changed since it was asked for.',
      (core) => actionRule(core, 'require_approval'),
    ],
    [
      'the App changed the Action',
      'The approved call did not run. What it names has changed or is gone since it was asked for.',
      (core) => birds.in(core).redefine('Count other birds.'),
    ],
  ])(
    'does not run when %s before the decision, and the person reads why',
    async (_what, why, change) => {
      // A-MED-12, A-MED-27, A-POL-104
      const opened = await openWorkers(seed);
      const call = await callOfEndedTurn(opened, APP_ACTION, seed.team.owner);
      await change(opened.core);
      await readsWhy(call, why);
    }
  );

  it('runs after the person of the Worker signed out', async () => {
    // A-POL-104: the membership of the person decides, and a browser session ends by itself.
    const { member, administrator } = seed.team;
    const { core } = shared.opened();
    const { session } = await openSession(core, member.email.split('@')[0]!);
    const waiting = await callOfEndedTurn(shared.opened(), APP_ACTION, member, session);
    const { task, mark, seen, approvalRequestId } = waiting;
    const headers = { 'content-type': 'application/json', origin: WEB_ORIGIN };
    const signOut = { method: 'POST', headers, body: '{}' };
    expect((await core.request('/api/auth/sign-out', signOut, session)).status).toBe(200);
    ok(await decide(core, task, approvalRequestId, administrator, 'granted'));
    expect(await seen()).toEqual([APP_ACTION.effect(mark)]);
  });

  it('does not run after the Token that started the Turn was withdrawn', async () => {
    // A-POL-104
    const { administrator, member } = seed.team;
    const { core } = shared.opened();
    const { token, tokenId } = await issueToken(core, administrator, member, { scope: 'user' });
    const session = { authorization: `Bearer ${token}` };
    const waiting = await callOfEndedTurn(shared.opened(), APP_ACTION, member, session);
    const { task, seen, approvalRequestId } = waiting;
    ok(await core.call('credential.revoke', { kind: 'access-token', id: tokenId }, member.session));
    ok(await decide(core, task, approvalRequestId, member, 'granted'));
    expect(await outcomes(core, task, member)).toEqual([failed(NO_ACCESS)]);
    expect(await seen()).toEqual([]);
  });

  it.each<readonly [string, Outcome[], (goal: OpenGoal) => Promise<void>]>([
    ['is still the approved one', [RAN], async () => {}],
    [
      'ended with its Goal',
      [],
      async (goal) => {
        const { changeRevision: expectedRevision } = (await goal.read()).goal;
        ok(
          await confirmCascade({
            call: goal.call,
            operation: 'goal.cancel',
            address: goal.address,
            input: { reason: 'Not needed.', expectedRevision },
            unchanged: async () => {
              expectGoalNotCancelling((await goal.read()).goal);
            },
          })
        );
      },
    ],
    [
      'gave way to another one that gives the same Tool',
      [RAN],
      (goal) => replaceDelegation(goal, true),
    ],
    [
      'gave way to another one without the Tool',
      [failed(TOOL_PROHIBITED)],
      (goal) => replaceDelegation(goal, false),
    ],
    [
      'is still the approved one after a change of the intent',
      [RAN],
      async (goal) => {
        const intent = 'Count the birds of one garden';
        ok(await goal.call('goal.intent.revise', { ...goal.address, intent, expectedRevision: 0 }));
      },
    ],
  ])('checks the current delegation of a Goal, which %s', async (_what, outcome, change) => {
    // A-MED-27, A-PRT-59
    const { workspaceId, owner } = seed.team;
    const { core, host } = shared.opened();
    giveWork(host);
    const goal = await openGoal(
      seed,
      provider,
      ({ record, results }) =>
        record.tasks.length + results.length === 0
          ? dispatchFor(record, 'Count the birds.', {}, [ACTION_TOOL(workspaceId)])
          : { text: 'Given.' },
      owner,
      { resources: [toolResource(workspaceId), ACTION_TOOL(workspaceId)] },
      shared.opened()
    );
    await goal.selectCard();
    const turn = await goal.worker();
    const { threadId, turnId } = turn.lineage;
    const task = { workspaceId, threadId, turnId };
    shared.endWithCase(task, owner);
    const { mark, seen, approvalRequestId } = await waitingCall(
      { core, host, person: owner, task, turn },
      APP_ACTION
    );
    accepted(await turn.finish());
    await ended(goal, turn);
    await change(goal);
    const reply = await decide(core, task, approvalRequestId, owner, 'granted');
    // The end of a Goal ends its requests. In every other case Core decides when it runs the call.
    if (outcome.length === 0) expectRefused(reply);
    else ok(reply);
    expect(await outcomes(core, task, owner)).toEqual(outcome);
    expect(await seen()).toEqual(outcome[0] === RAN ? [APP_ACTION.effect(mark)] : []);
  });

  it('is not run by a Worker whose Turn is over', async () => {
    // A-POL-118
    const { owner } = seed.team;
    const waiting = await callOfEndedTurn(shared.opened(), APP_ACTION, owner);
    const { core, task, turn, mark, seen } = waiting;
    const reply = await turn.tool(
      APP_ACTION.server,
      APP_ACTION.name,
      APP_ACTION.input(turn, mark),
      'later'
    );
    expect(reply.status, reply.text).toBe(401);
    expect(await requestsIn(core, task, owner)).toHaveLength(1);
    expect(await seen()).toEqual([]);
  });

  it('runs at most once when Core stops before the decision or dies while the person decides', async () => {
    // A-PRT-60, A-FLT-60
    const { owner } = seed.team;
    const opened = await openWorkers(seed);
    const calls = [];
    for (let count = 0; count < 4; count += 1)
      calls.push(await callOfEndedTurn(opened, APP_ACTION, owner));
    const [first, ...others] = calls;
    await opened.core.stop();
    let core = await restart(opened.core);
    ok(await decide(core, first!.task, first!.approvalRequestId, owner, 'granted'));
    expect(await first!.seen(core)).toEqual([APP_ACTION.effect(first!.mark)]);

    for (const [index, wait] of [0, 15, 40].entries()) {
      const { host, task, mark, seen, approvalRequestId } = others[index]!;
      const requestId = randomUUID();
      const answer = () => decide(core, task, approvalRequestId, owner, 'granted', requestId);
      const lost = answer().catch(() => null);
      await setTimeout(wait);
      await core.kill();
      await lost;
      core = await restart(core, { host });
      const once = [APP_ACTION.effect(mark)];
      const before = await seen(core);
      const isDecided = (await outcomes(core, task, owner)).length > 0;
      expect(isDecided ? [[], once] : [[]]).toContainEqual(before);
      // When Core never had the decision, the call runs now. Otherwise nothing more happens.
      ok(await answer());
      const after = isDecided ? before : once;
      expect(await seen(core)).toEqual(after);
      ok(await answer());
      expect(await seen(core)).toEqual(after);
    }
  });
});
