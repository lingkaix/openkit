// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  copyRoot,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { mcpToolDef } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  toolResult,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

const SERVER = 'team-tool';
const SECRET = `fixture-secret-${randomUUID()}`;
const ANSWER = 'The answer of the Worker';

let upstream: McpHttpStub;
/** The messages that reached the tool server. */
const received: string[] = [];
let provider: ModelProvider;
/** A team whose agent has the tool server, and the same team before the agent got it. */
let seed: WorkerSeed;
let without: WorkerSeed;

beforeAll(async () => {
  upstream = await createMcpHttpStub({ onCall: (message) => received.push(message) });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const operator = await openOperator(core, administrator);
  const { mcpId } = await registerTool(core, operator, { kind: 'server' }, upstream.url);
  const secret = { material: SECRET };
  const { referenceId } = ok(await core.call('vault.server-mcp-secret-create', secret, operator));
  const { grantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId, destination: new URL(upstream.url).origin },
      operator
    )
  );
  const { referenceId: personRef } = ok(
    await core.call(
      'vault.server-mcp-secret-create',
      { material: `fixture-person-${randomUUID()}` },
      operator
    )
  );
  const { grantId: personGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      {
        referenceId: personRef,
        actionMcpTarget: { serverId: mcpId, endpoint: upstream.url, slot: 'token' },
      },
      operator
    )
  );
  const { entry, revision } = ok(
    await core.call('administration.server-mcp-read', { mcpId }, operator)
  );
  const binding = {
    mcpId,
    expectedRevision: revision,
    bindingRevision: entry.bindingRevision,
    allowedTools: ['echo'],
    enabled: true,
    schemaPolicy: 'tracking',
    timeoutMs: 10_000,
    personActions: {
      tools: [{ name: 'echo', effect: 'read', definition: mcpToolDef('echo') }],
      credentialBindings: [
        {
          slot: 'token',
          vaultGrantId: personGrantId,
          sink: { kind: 'header', name: 'Authorization' },
          presentation: 'bearer',
        },
      ],
    },
    credentialBindings: [
      {
        slot: 'token',
        vaultGrantId: grantId,
        sink: { kind: 'header', name: 'Authorization' },
        presentation: 'bearer',
      },
    ],
  };
  ok(await core.call('administration.server-mcp-update-binding', binding, operator));
  await core.stop();

  without = { ...seed, team: { ...seed.team, dataRoot: await copyRoot(dataRoot) } };
  const withServer = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    };
    const currentAgent = await readStandingConfig(withServer, administrator.session, agentKey);
    await applyStandingConfig(
      withServer,
      administrator.session,
      agentKey,
      { ...currentAgent.document, mcp: [{ id: SERVER }] },
      currentAgent,
      `Attach MCP server ${SERVER} to ${WORKER_AGENT}`
    );
  } finally {
    await withServer.stop();
  }
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  // The case about a failing server stops it already.
  await upstream?.close().catch(() => undefined);
});

/** A Worker that runs until the case ends it. */
async function running(from = seed) {
  const { workspaceId, owner } = from.team;
  const { core, host } = await openWorkers(from);
  const ordinary = host.worker;
  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  return { core, host, task, ordinary, turn: await workerTurn(host, task) };
}

describe('a tool server of the team', () => {
  it('gets its secret with the call, and the Worker never gets it', async () => {
    // A-VLT-17, A-VLT-28, A-SBX-60
    const { core, host, task, turn } = await running();
    const told = [await turn.tools(SERVER)];
    const before = upstream.observedHeaders.length;
    told.push(await turn.tool(SERVER, 'echo', { message: 'heron' }));
    expect(received).toContain('heron');
    const presented = upstream.observedHeaders
      .slice(before)
      .map((headers) => headers.get('authorization'));
    expect(presented).toContain(`Bearer ${SECRET}`);

    // The same holds for the key of the model provider.
    const asked = provider.requests.length;
    told.push(await turn.infer('A question of the Worker'));
    const key = provider.requests[asked]?.authorization?.replace(/^Bearer /, '');
    expect(key).toBeTruthy();

    told.push(await turn.finish());
    for (const reply of told) accepted(reply);
    await endOfTask(core, host, task, seed.team.owner);
    /** The files, the commands and the answers that the Worker got. */
    const handed = [
      ...host.given.map(({ bytes }) => bytes.toString('latin1')),
      JSON.stringify(host.commands),
      ...told.map(({ text }) => text),
    ].join('\n');
    // The search sees what a Worker gets: its own credential is there.
    expect(handed).toContain(turn.capabilityToken);
    for (const secret of [SECRET, key!])
      for (const form of ['utf8', 'base64', 'hex'] as const)
        expect(
          handed.includes(Buffer.from(secret).toString(form).replace(/=+$/, '')),
          `as ${form}`
        ).toBe(false);
  });

  it('is not reachable for an agent that did not get it', async () => {
    // A-POL-20, A-POL-118
    const { turn } = await running(without);
    const reached = received.length;
    const contacts = upstream.observedHeaders.length;
    expect((await turn.tools(SERVER)).text).not.toContain('echo');
    const reply = await turn.tool(SERVER, 'echo', { message: 'reeds' });
    expect(() => toolResult(reply)).toThrow();
    expect(received).toHaveLength(reached);
    expect(upstream.observedHeaders).toHaveLength(contacts);
  });

  it('serves no Worker of a person whom Policy takes it away from, and still serves the others', async () => {
    // A-POL-27, A-POL-39
    const { workspaceId, administrator, owner, member } = seed.team;
    const { core, host, task, turn } = await running();
    const container = { owner: { kind: 'workspace', workspaceId }, kind: 'workspace' };
    const statement = {
      id: 'no-tool-for-one-person',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-22T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['tool.use'],
        resources: [{ kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' }],
      },
      lifetime: { anchor: { ...container, id: workspaceId } },
    };
    accepted(await turn.tools(SERVER));
    toolResult(await turn.tool(SERVER, 'echo', { message: 'before' }));
    expect(received).toContain('before');
    const proposal = await proposePolicy(core, provider, administrator, (document) => ({
      ...document,
      statements: [...document.statements, statement],
    }));
    ok(await core.call('administration.configuration-apply', proposal, administrator.session));

    // The rule holds for the Worker that runs already, and for the next one of this person.
    const refused = async (worker: WorkerTurn, message: string) => {
      const reply = await worker.tool(SERVER, 'echo', { message });
      expect(() => toolResult(reply), message).toThrow();
      expect(received).not.toContain(message);
      accepted(await worker.finish());
    };
    await refused(turn, 'the running Worker');
    await endOfTask(core, host, task, owner);
    const again = await startTask(core, workspaceId, owner);
    const next = await workerTurn(host, again);
    await next.tools(SERVER);
    await refused(next, 'the next Worker');
    await endOfTask(core, host, again, owner);

    const other = await workerTurn(host, await startTask(core, workspaceId, member));
    accepted(await other.tools(SERVER));
    toolResult(await other.tool(SERVER, 'echo', { message: 'another person' }));
    expect(received).toContain('another person');
  });

  it('ends only the call when it fails', async () => {
    // A-FLT-91
    const { core, host, task, turn, ordinary } = await running();
    const { workspaceId, owner } = seed.team;
    accepted(await turn.tools(SERVER));
    await upstream.close();
    const reply = await turn.tool(SERVER, 'echo', { message: 'late' });
    expect(() => toolResult(reply)).toThrow();

    turn.say(ANSWER);
    accepted(await turn.finish());
    const ended = await endOfTask(core, host, task, owner);
    expect(ended).toMatchObject({ status: 'completed', error: null });
    expect(JSON.stringify(ended.items)).toContain(ANSWER);

    // Later work of the same agent does not need the server.
    host.worker = ordinary;
    const later = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, later, owner)).toMatchObject({ status: 'completed' });
  });
});
