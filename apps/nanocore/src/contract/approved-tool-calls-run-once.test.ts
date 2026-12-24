// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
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

const TOOLS: readonly [readonly [string, GovernedTool], readonly [string, GovernedTool]] = [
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
async function waitingCall(tool: GovernedTool, person: Person) {
  const { core, host } = await openWorkers(seed);
  const mark = randomUUID();
  host.exported = (path, turn) =>
    path.endsWith('report.md') ? Buffer.from('Report') : turn.transcript(path);
  host.worker = (turn) => turn.start();
  const task = await startTask(core, seed.team.workspaceId, person);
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

  it('runs once when it is approved after the Turn that asked has ended, and a later Turn learns the result', async () => {
    // A-PRT-73
    const { owner } = seed.team;
    const waiting = await waitingCall(tool, owner);
    const { core, host, task, turn, mark, seen, approvalRequestId } = waiting;
    accepted(await turn.finish());
    await endOfTask(core, host, task, owner);
    expect(await seen()).toEqual([]);
    ok(await decide(core, task, approvalRequestId, owner, 'granted'));
    const next = await eventually(
      'the Turn that learns the result',
      async () => host.turns.find(({ lineage }) => lineage.turnId !== task.turnId),
      host
    );
    expect(next.input).toContain(mark);
    expect(await seen()).toEqual([tool.effect(mark)]);
  });

  it('does not run when the person of the Worker leaves the Workspace after the approval and before the call', async () => {
    // A-PRT-73, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const waiting = await waitingCall(tool, member);
    const { core, host, task, turn, seen, approvalRequestId } = waiting;
    accepted(await turn.finish());
    await endOfTask(core, host, task, member);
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
