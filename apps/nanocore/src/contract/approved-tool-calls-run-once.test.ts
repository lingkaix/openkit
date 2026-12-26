// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BirdApp } from '../test-support/app-actions.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Person,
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
  planFirst,
  proposal,
  toolResource,
  whenIdle,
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
  endOfTask,
  eventually,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

/** The tool server of the team. It counts what reaches it. */
let upstream: McpHttpStub;
/** Every call that reached the tool server, with its arguments. */
const received: { readonly name: string; readonly arguments: { readonly message: string } }[] = [];
let onReceived: (() => void) | undefined;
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
  const { mcpId, revision } = await registerTool(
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
    expectedRevision: revision,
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
      onReceived?.();
    },
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { dataRoot } = seed.team;
  const agent = join(dataRoot, 'config', 'agents', 'codex.agent.jsonc');
  const text = await readFile(agent, 'utf8');
  await writeFile(agent, text.replace(/"mcp":\s*\[\]/, '"mcp": [{ "id": "team-tool" }]'));
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await supplyTool(core);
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

/** The requests for approval that a person sees in the Thread of a Task. */
async function requestsIn(core: Core, task: WorkerTask, { session }: Person): Promise<string[]> {
  const { workspaceId, threadId } = task;
  const { items } = ok(await core.call('thread.items', { workspaceId, threadId }, session));
  return items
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

/** A running Worker of one person that called one Tool, which a person has to approve. */
async function waitingCall(
  tool: GovernedTool,
  person: Person,
  signIn: (core: Core) => Promise<Caller> = async () => person.session
) {
  const { core, host } = await openWorkers(seed);
  const mark = randomUUID();
  host.exported = (path, turn) =>
    path.endsWith('report.md') ? Buffer.from('Report') : turn.transcript(path);
  host.worker = (turn) => turn.start();
  const starter = { ...person, session: await signIn(core) };
  const task = await startTask(core, seed.team.workspaceId, starter);
  const turn = await workerTurn(host, task);
  // An agent reads which Tools it has before it calls one.
  accepted(await turn.tools(tool.server));
  /** The Worker calls the Tool. The same `id` repeats a call, as after an answer that got lost. */
  const call = async (id: string, arguments_ = tool.input(turn, mark)) => {
    const reply = await turn.tool(tool.server, tool.name, arguments_, id);
    accepted(reply);
    return reply;
  };
  const { text } = await call('first');
  const [approvalRequestId, ...more] = await requestsIn(core, task, person);
  if (!approvalRequestId || more.length)
    throw new Error(`The call raised no request, or several. The Worker was told: ${text}`);
  const seen = (now = core) => tool.effects(now, seed.team.owner, mark);
  return { core, host, task, turn, mark, call, seen, approvalRequestId };
}

/** The same call when the Turn of its Worker is over and still nobody has decided. */
async function callOfEndedTurn(...[tool, person, signIn]: Parameters<typeof waitingCall>) {
  const waiting = await waitingCall(tool, person, signIn);
  accepted(await waiting.turn.finish());
  await endOfTask(waiting.core, waiting.host, waiting.task, person);
  return waiting;
}

const restarted = ({ dataRoot }: Core) => startCore({ dataRoot, mode: 'server', identified: true });

describe.each(TOOLS)('a Tool call that %s and needs approval', (_what, tool) => {
  it('runs once for a member who does not own the Workspace', async () => {
    // A-PRT-73, A-POL-104
    const { member } = seed.team;
    const waiting = await waitingCall(tool, member);
    const { core, task, mark, call, seen, approvalRequestId } = waiting;
    const requestId = randomUUID();
    ok(await decide(core, task, approvalRequestId, member, 'granted', requestId));
    const once = [tool.effect(mark)];
    expect(await seen()).toEqual(once);

    ok(await decide(core, task, approvalRequestId, member, 'granted', requestId));
    await call('first');
    expect(await seen()).toEqual(once);
  });

  it('does not run when an administrator prohibited the Tool before the decision', async () => {
    // A-PRT-73, A-POL-104
    const { owner } = seed.team;
    const { core, task, seen, approvalRequestId } = await waitingCall(tool, owner);
    await rule(core, 'prohibit');
    await decide(core, task, approvalRequestId, owner, 'granted');
    expect(await seen()).toEqual([]);
  });

  it('does not run when an administrator turned the Tools of Workers off before the decision', async () => {
    const { owner } = seed.team;
    const { core, task, seen, approvalRequestId } = await waitingCall(tool, owner);
    await turnWorkerToolsOff(core);
    await decide(core, task, approvalRequestId, owner, 'granted');
    expect(await seen()).toEqual([]);
  });

  it('does not run when the person of the Worker left the Workspace before the decision', async () => {
    // A-PRT-73, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, task, seen, approvalRequestId } = await waitingCall(tool, member);
    await removeMember(core, workspaceId, owner, member);
    const reply = await decide(core, task, approvalRequestId, administrator, 'granted');
    expect(reply.status, reply.raw).toBe(409);
    expect(await seen()).toEqual([]);
  });
});

// `storage/worker-tools.test.ts` and `runtime/openkit-generative-tools.contract.test.ts` prove the same for a call that hands in a file.
describe('a Tool call that reaches a tool server of the team and needs approval', () => {
  const [, [, tool]] = TOOLS;

  it('waits for the responsible person, and then runs once with exactly what the Worker asked for', async () => {
    // A-PRT-73, A-PRT-74
    const { owner, member } = seed.team;
    const waiting = await waitingCall(tool, owner);
    const { core, task, turn, mark, call, seen, approvalRequestId } = waiting;
    await call('first');
    expect((await decide(core, task, approvalRequestId, member, 'granted')).status).not.toBe(200);
    expect(await seen()).toEqual([]);

    const requestId = randomUUID();
    ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
    const once = [tool.effect(mark)];
    expect(await seen()).toEqual(once);

    // Neither a repeated decision nor a repeated call runs it again.
    ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
    await decide(core, task, approvalRequestId, owner, 'granted');
    await call('first');
    expect(await seen()).toEqual(once);

    // The decision covers this call and no other.
    const other = randomUUID();
    await call('second', tool.input(turn, other));
    expect(await tool.effects(core, owner, other)).toEqual([]);

    await core.kill();
    const later = await restarted(core);
    await decide(later, task, approvalRequestId, owner, 'granted', requestId);
    expect(await seen(later)).toEqual(once);
  });

  it('never runs after a refusal', async () => {
    // A-PRT-73
    const { owner } = seed.team;
    const { core, task, call, seen, approvalRequestId } = await waitingCall(tool, owner);
    ok(await decide(core, task, approvalRequestId, owner, 'denied'));
    expect((await decide(core, task, approvalRequestId, owner, 'granted')).status).not.toBe(200);
    await call('first');
    expect(await seen()).toEqual([]);

    await core.kill();
    const later = await restarted(core);
    await decide(later, task, approvalRequestId, owner, 'granted');
    expect(await seen(later)).toEqual([]);
  });

  it.each(TOOLS.slice(1))(
    'runs once when it %s and is approved after the Turn that asked has ended, and a later Turn learns the result',
    async (_what, tool) => {
      // A-PRT-73, A-POL-104
      const { owner } = seed.team;
      const waiting = await callOfEndedTurn(tool, owner);
      const { core, host, task, mark, seen, approvalRequestId } = waiting;
      expect(await seen()).toEqual([]);
      const requestId = randomUUID();
      ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
      ok(await decide(core, task, approvalRequestId, owner, 'granted', requestId));
      const next = await eventually(
        'the Turn that learns the result',
        async () => host.turns.find(({ lineage }) => lineage.turnId !== task.turnId),
        host
      );
      expect(next.input).toContain(mark);
      expect(await seen()).toEqual([tool.effect(mark)]);
    }
  );

  it('does not run when the person of the Worker leaves the Workspace after the approval and before the call', async () => {
    // A-PRT-73, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, task, seen, approvalRequestId } = await callOfEndedTurn(tool, member);
    await core.stop();
    // A new process has to connect to the tool server before it sends the approved call.
    const later = await restarted(core);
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
    const { core, task, mark, seen, approvalRequestId } = await waitingCall(tool, owner);
    const requestId = randomUUID();
    const reached = new Promise<void>((resolve) => {
      onReceived = resolve;
    });
    const decision = decide(core, task, approvalRequestId, owner, 'granted', requestId).catch(
      () => undefined
    );
    await reached;
    onReceived = undefined;
    await core.kill();
    await decision;
    const later = await restarted(core);
    await decide(later, task, approvalRequestId, owner, 'granted', requestId);
    await decide(later, task, approvalRequestId, owner, 'granted');
    // Core settles what the process left open soon after its start.
    await setTimeout(3_000);
    expect(await seen(later)).toEqual([tool.effect(mark)]);
  });
});

it.each(TOOLS.slice(1))(
  'does not run a Tool call that %s when a person stopped its Turn before the approval',
  async (_what, tool) => {
    // A-POL-104
    const { owner } = seed.team;
    const { core, host, task, seen, approvalRequestId } = await waitingCall(tool, owner);
    ok(await core.call('turn.interrupt', { ...task }, owner.session));
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    const reply = await decide(core, task, approvalRequestId, owner, 'granted');
    expect(reply.status).toBe(409);
    expect(reply.raw).toContain('pending_request_already_decided');
    expect(await seen()).toEqual([]);
  }
);

const PLAN = 'goal.plan.approve';
const ACTION_TOOL = (workspaceId: string) =>
  toolResource(workspaceId, 'action_call', 'openkit-generative');

/** A Plan that also gives the Tool with which a Worker calls the Actions of Apps. */
function planWithAction(record: Parameters<typeof proposal>[0]) {
  const { goalDomain, ...plan } = proposal(record);
  const { scope } = goalDomain;
  const resources = [...scope.resources, ACTION_TOOL(record.goal.workspaceId)];
  return { ...plan, goalDomain: { ...goalDomain, scope: { ...scope, resources } } };
}

/** Puts another Plan in the place of the approved one, while the Coordinator does nothing else. */
async function approveOther(goal: OpenGoal, planOf: typeof planWithAction | typeof proposal) {
  const propose = async () => {
    const { commitment, ...plan } = planOf(await goal.read());
    const other = { ...plan, commitment: { ...commitment, boundaries: 'Two birds' } };
    return goal.call('goal.plan.propose', { ...goal.address, ...other });
  };
  ok(await whenIdle(propose));
  await goal.decide(PLAN);
}

describe('a call that adds an entry to an App and is approved after its Turn', () => {
  const [, , [, tool]] = TOOLS;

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
    [
      'the Tool was prohibited',
      'The rules or the Plan do not allow this Tool any more.',
      (core) => rule(core, 'prohibit'),
    ],
    [
      'the Tools of Workers were turned off',
      'An administrator turned off the use of this Tool.',
      turnWorkerToolsOff,
    ],
    [
      'a rule prohibited Actions',
      'The access that it needs is gone.',
      (core) => actionRule(core, 'prohibit'),
    ],
    [
      'a rule let Actions wait for an approval',
      'The rules about Actions have changed since it was asked for.',
      (core) => actionRule(core, 'require_approval'),
    ],
    [
      'the App changed the Action',
      'What it names has changed or is gone since it was asked for.',
      (core) => birds.in(core).redefine('Count other birds.'),
    ],
  ])(
    'does not run when %s before the decision, and the person reads why',
    async (_what, why, change) => {
      // A-MED-12, A-MED-27, A-POL-104
      const { owner } = seed.team;
      const { core, host, task, approvalRequestId } = await callOfEndedTurn(tool, owner);
      await change(core);
      ok(await decide(core, task, approvalRequestId, owner, 'granted'));
      const next = await eventually(
        'the Turn that learns the result',
        async () => host.turns.find(({ lineage }) => lineage.turnId !== task.turnId),
        host
      );
      expect(next.input).toContain('"disposition":"execution-error"');
      const { workspaceId, threadId } = task;
      const { items } = ok(
        await core.call('thread.items', { workspaceId, threadId }, owner.session)
      );
      expect(items.find(({ type }: { type: string }) => type === 'tool-call')).toMatchObject({
        status: 'failed',
        error: `The approved call did not run. ${why}`,
      });
      const app = { workspaceId, appId: birds.appId };
      const { schemaRevision } = ok(await core.call('kernel.apps.get', app, owner.session));
      const all = { ...app, collection: 'birds', schemaRevision };
      expect(ok(await core.call('kernel.records.list', all, owner.session)).items).toEqual([]);
    }
  );

  it('does not run when the person of the Worker left the Workspace before the decision', async () => {
    // A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, task, seen, approvalRequestId } = await callOfEndedTurn(tool, member);
    await removeMember(core, workspaceId, owner, member);
    const reply = await decide(core, task, approvalRequestId, administrator, 'granted');
    expect(reply.status, reply.raw).toBe(409);
    expect(await seen()).toEqual([]);
  });

  it('runs after the person of the Worker signed out', async () => {
    // A-POL-104: the membership of the person decides, and a browser session ends by itself.
    const { member, administrator } = seed.team;
    const { core, task, mark, seen, approvalRequestId } = await callOfEndedTurn(tool, member);
    const headers = { 'content-type': 'application/json', origin: WEB_ORIGIN };
    const signOut = { method: 'POST', headers, body: '{}' };
    expect((await core.request('/api/auth/sign-out', signOut, member.session)).status).toBe(200);
    ok(await decide(core, task, approvalRequestId, administrator, 'granted'));
    expect(await seen()).toEqual([tool.effect(mark)]);
  });

  it('does not run after the Token that started the Turn was withdrawn', async () => {
    // A-POL-104
    const { administrator, member } = seed.team;
    let tokenId = '';
    const waiting = await callOfEndedTurn(tool, member, async (core) => {
      const issued = await issueToken(core, administrator, member, { scope: 'user' });
      tokenId = issued.tokenId;
      return { authorization: `Bearer ${issued.token}` };
    });
    const { core, task, seen, approvalRequestId } = waiting;
    ok(await core.call('credential.revoke', { kind: 'access-token', id: tokenId }, member.session));
    await decide(core, task, approvalRequestId, member, 'granted');
    expect(await seen()).toEqual([]);
  });

  it.each<readonly [string, number, (goal: OpenGoal) => Promise<void>]>([
    ['is still the approved one', 1, async () => {}],
    [
      'ended with its Goal',
      0,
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
      1,
      (goal) => approveOther(goal, planWithAction),
    ],
    ['gave way to another one without the Tool', 0, (goal) => approveOther(goal, proposal)],
    [
      'is still the approved one after a change of the intent',
      1,
      async (goal) => {
        const intent = 'Count the birds of one garden';
        ok(await goal.call('goal.intent.revise', { ...goal.address, intent, expectedRevision: 0 }));
      },
    ],
  ])(
    'follows the Plan of a Goal, which %s',
    async (_what, entries, change) => {
      // A-MED-27, A-PRT-59
      const { workspaceId, owner } = seed.team;
      const goal = await openGoal(seed, provider, (view) => {
        const { record, results } = view;
        if (record.goal.activePlanVersionId === null && record.cards.length === 0)
          if (results.length === 1) {
            const plan = planWithAction(results[0]);
            return { toolCalls: [{ name: 'goal_plan_propose', arguments: plan }] };
          }
        return (
          planFirst(view) ??
          (record.tasks.length + results.length === 0
            ? dispatchFor(record, 'Count the birds.', {}, [ACTION_TOOL(workspaceId)])
            : { text: 'Given.' })
        );
      });
      await goal.decide(PLAN);
      const worker = await goal.worker();
      const mark = randomUUID();
      accepted(await worker.tool(tool.server, tool.name, tool.input(worker, mark), 'first'));
      const { threadId, turnId } = worker.lineage;
      const task = { workspaceId, threadId, turnId };
      const [approvalRequestId] = await requestsIn(goal.core(), task, owner);
      if (!approvalRequestId) throw new Error('The call raised no request.');
      accepted(await worker.finish());
      await ended(goal, worker);
      await change(goal);
      await decide(goal.core(), task, approvalRequestId, owner, 'granted');
      expect(await tool.effects(goal.core(), owner, mark)).toHaveLength(entries);
    },
    240_000
  );

  it('is not run by a Worker whose Turn is over', async () => {
    // A-POL-118
    const { owner } = seed.team;
    const { turn, mark, seen } = await callOfEndedTurn(tool, owner);
    const reply = await turn.tool(tool.server, tool.name, tool.input(turn, mark), 'later');
    expect(reply.status, reply.text).toBeGreaterThanOrEqual(400);
    expect(await seen()).toEqual([]);
  });

  it('runs at most once when Core stops before the decision or dies while the person decides', async () => {
    // A-PRT-60, A-FLT-60
    const { owner } = seed.team;
    const waiting = await callOfEndedTurn(tool, owner);
    const { task, mark, seen, approvalRequestId } = waiting;
    await waiting.core.stop();
    let core = await restarted(waiting.core);
    ok(await decide(core, task, approvalRequestId, owner, 'granted'));
    expect(await seen(core)).toEqual([tool.effect(mark)]);
    await core.kill();

    for (const wait of [0, 15, 40]) {
      const other = await callOfEndedTurn(tool, owner);
      const requestId = randomUUID();
      const answer = () =>
        decide(core, other.task, other.approvalRequestId, owner, 'granted', requestId);
      core = other.core;
      const lost = answer().catch(() => null);
      await setTimeout(wait);
      await core.kill();
      await lost;
      core = await restarted(core);
      const before = await other.seen(core);
      // When Core never had the decision, the call runs now. Otherwise nothing more happens.
      await answer();
      const after = await other.seen(core);
      expect([before, [tool.effect(other.mark)]]).toContainEqual(after);
      await answer();
      expect(await other.seen(core)).toEqual(after);
      await core.stop();
    }
  });
});
