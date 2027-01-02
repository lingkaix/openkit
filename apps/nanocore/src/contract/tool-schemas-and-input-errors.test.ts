// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { administer } from '../test-support/administration-conversation.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  admitConversations,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import {
  accepted,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';

/*
 * Deciding contract cases for assistant-tool-schema-1225 (A-MED-23, A-MED-26, A-MED-39, A-PRT-122):
 * (a) Every Tool really sent on the wire has top-level type "object" with properties and no $schema or top-level union.
 * (b) Refusal of stringified JSON in administration.configuration.propose names the field and expected type without silent coercion, enabling recovery in the same Turn.
 * (c) Invalid arguments across internal roles, direct operations, Remote MCP, and Worker MCP never repeat sent values or unknown keys, and /mcp keeps authorization check order.
 * (d) Every valid proposal family (provider, gateway, policy, agent) passes both the published wire schema (Ajv2020) and running Core.
 */

const TEAM_SERVER = 'team-tool';
const GRANT = 'github-git-read';
const VALUE_MARKER = 'marker-private-value-canary-1225';
const UNKNOWN_KEY_MARKER = 'marker_unknown_key_canary_1225';
const AFTER_RULES = [
  { method: 'GET', path: '/example/widgets.git/info/refs*' },
  { method: 'POST', path: '/example/widgets.git/git-upload-pack' },
  { method: 'GET', path: '/example/gadgets.git/info/refs*' },
  { method: 'POST', path: '/example/gadgets.git/git-upload-pack' },
];

let provider: ModelProvider;
let upstream: McpHttpStub;
let seed: WorkerSeed;

function expectObjectToolSchema(surface: string, name: string, schema: Record<string, unknown>) {
  expect(schema.type, `${surface} ${name}`).toBe('object');
  expect(
    typeof schema.properties === 'object' &&
      schema.properties !== null &&
      !Array.isArray(schema.properties),
    `${surface} ${name} properties`
  ).toBe(true);
  for (const forbidden of ['$schema', 'oneOf', 'anyOf', 'allOf'] as const) {
    expect(schema, `${surface} ${name} omits ${forbidden}`).not.toHaveProperty(forbidden);
  }
}

const wireTools = (
  request: ModelRequest
): Array<{ name: string; parameters: Record<string, unknown> }> =>
  (request.body?.tools ?? []).map(
    (tool: { function: { name: string; parameters: Record<string, unknown> } }) => ({
      name: tool.function.name,
      parameters: tool.function.parameters,
    })
  );

beforeAll(async () => {
  upstream = await createMcpHttpStub({
    toolNames: ['echo'],
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
      additionalProperties: false,
    },
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, workspaceId, owner, administrator } = seed.team;

  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const agent = await readStandingConfig(core, administrator.session, agentKey);
  if (!agent.currentRevisionId || !agent.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  const sandbox = {
    ...(agent.document.sandbox as Record<string, unknown>),
    network: (
      (agent.document.sandbox as { network: Array<{ id: string; rules: unknown }> }).network ?? []
    ).map((grant) =>
      grant.id === GRANT
        ? {
            ...grant,
            rules: [
              { method: 'GET', path: '/example/widgets.git/info/refs' },
              ...AFTER_RULES.slice(2),
            ],
          }
        : grant
    ),
  };
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    { ...agent.document, sandbox, mcp: [{ id: TEAM_SERVER }] },
    agent,
    'Give the Worker Agent the team tool and a short Git read grant.'
  );
  const sourcesKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };
  const sources = await readStandingConfig(core, administrator.session, sourcesKey);
  await applyStandingConfig(
    core,
    administrator.session,
    sourcesKey,
    {
      schemaVersion: 2,
      sources: [
        {
          id: 'workspace-repository',
          kind: 'git',
          displayName: 'example/widgets',
          status: 'active',
          access: 'read-write',
          sensitivity: 'public',
          allowedSlotKinds: ['worktree'],
          repository: { role: 'primary', worktreeMode: 'public-readonly' },
          locator: {
            kind: 'git',
            url: 'https://github.com/example/widgets.git',
            commit: 'a'.repeat(40),
          },
        },
      ],
    },
    sources,
    'Attach the Workspace repository.'
  );
  await joinWorkspace(core, workspaceId, owner, administrator);
  await admitConversations(core, provider, administrator);
  const operator = await openOperator(core, administrator);
  const { readSet } = ok(await core.call('administration.server-mcp-list', {}, operator));
  ok(
    await core.call(
      'administration.server-mcp-create',
      {
        id: TEAM_SERVER,
        displayName: 'Team tool',
        allowedTools: [],
        declaration: { kind: 'http', endpoint: upstream.url },
        expectedReadSet: readSet,
      },
      operator
    )
  );
  const {
    entry,
    readSet: mcpSet,
    credentialBindings,
  } = ok(await core.call('administration.server-mcp-read', { mcpId: TEAM_SERVER }, operator));
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId: TEAM_SERVER,
        expectedReadSet: mcpSet,
        bindingRevision: entry.bindingRevision,
        allowedTools: ['echo'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings,
      },
      operator
    )
  );
  await core.stop();
}, 180_000);

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

async function startFailedGitTask(core: Core, host: OutsideHost): Promise<WorkerTask> {
  const explanation = {
    code: 'git_fetch_http_refused',
    stage: 'workspace_materialization',
    operation: 'git.fetch',
    dependency: 'git_remote',
    producer: 'worker-shim',
    observedAt: '2026-12-25T04:00:00.000Z',
    basis: 'direct_observation',
    subprocess: 'exit',
    httpStatus: 403,
    enforcement: 'unavailable',
    evidence: { availability: 'partial', outputTruncated: false },
  };
  const previous = host.answer;
  host.answer = (command) =>
    command.operation === 'session.open'
      ? {
          body: {
            reasonCode: 'dependency_failed',
            startupFailure: { stage: explanation.stage, reason: explanation.code, explanation },
          },
          disposition: 'refused',
        }
      : undefined;
  try {
    const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
    expect((await endOfTask(core, host, task, seed.team.owner)).error).toMatchObject({
      explanation,
    });
    return task;
  } finally {
    host.answer = previous;
  }
}

describe('Tool schemas and input-error contracts (A-MED-23, A-MED-26, A-MED-39, A-PRT-122)', () => {
  it('(a) sends top-level object Tool schemas across internal roles, Remote MCP, and Worker MCP', async () => {
    const { core, host } = await openWorkers(seed);
    const { administrator, owner, workspaceId } = seed.team;
    provider.answer = () => ({ text: 'Done.' });

    const adminStart = provider.requests.length;
    ok(
      await core.call(
        'administration.conversation-submit',
        { input: 'Check server status.' },
        administrator.session
      )
    );
    const adminTools = wireTools(provider.requests[adminStart]!);
    expect(adminTools).toHaveLength(9);
    for (const tool of adminTools) expectObjectToolSchema('admin', tool.name, tool.parameters);
    const propose = adminTools.find((t) => t.name === 'administration_configuration_propose')!;
    expect(propose.parameters.required).toEqual([
      'targetFamily',
      'targetId',
      'expectedRevision',
      'changes',
    ]);
    expect(
      (propose.parameters.properties as Record<string, Record<string, unknown>>).changes?.type
    ).toBe('object');

    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Private', visibility: 'private' },
        owner.session,
        randomUUID()
      )
    );
    const assistantStart = provider.requests.length;
    ok(
      await core.call(
        'conversation.submit',
        { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'Summarize.' },
        owner.session,
        randomUUID()
      )
    );
    const assistantTools = wireTools(provider.requests[assistantStart]!);
    expect(assistantTools.length).toBeGreaterThan(15);
    for (const tool of assistantTools)
      expectObjectToolSchema('assistant', tool.name, tool.parameters);

    const goalStart = provider.requests.length;
    ok(
      await core.call(
        'goal.create',
        { workspaceId, intent: 'Inspect tool contracts.' },
        owner.session,
        randomUUID()
      )
    );
    await expect
      .poll(() =>
        provider.requests
          .slice(goalStart)
          .find((req) => wireTools(req).some((t) => t.name === 'goal_task_dispatch'))
      )
      .toBeDefined();
    for (const tool of wireTools(
      provider.requests
        .slice(goalStart)
        .find((req) => wireTools(req).some((t) => t.name === 'goal_task_dispatch'))!
    ))
      expectObjectToolSchema('goal', tool.name, tool.parameters);

    const knowledgeStart = provider.requests.length;
    await core.call('knowledge.ask', { workspaceId, question: 'What pages exist?' }, owner.session);
    expect(provider.requests.length).toBeGreaterThan(knowledgeStart);
    const knowledgeTools = wireTools(provider.requests[knowledgeStart]!);
    expect(knowledgeTools.length).toBeGreaterThan(0);
    for (const tool of knowledgeTools)
      expectObjectToolSchema('knowledge', tool.name, tool.parameters);

    const { token } = await issueToken(core, administrator, owner, { scope: 'user' });
    const agent = await connectAgent(core, token);
    for (const tool of (await agent.client.listTools()).tools)
      expectObjectToolSchema('remote-mcp', tool.name, tool.inputSchema as Record<string, unknown>);
    for (const op of ['action.search', 'action.call', 'kernel.apps.create'] as const) {
      const described = await agent.use('openkit_describe', { operation: op });
      expect(described.refused, op).toBe(false);
      expectObjectToolSchema('remote-describe', op, described.answer.inputSchema);
      if (op === 'action.search')
        expect(described.answer.inputSchema.required ?? []).not.toContain('limit');
    }

    host.worker = (turn) => turn.start();
    const worker = await workerTurn(host, await startTask(core, workspaceId, owner));
    for (const serverId of ['_discovery', 'openkit-work', 'openkit-generative'] as const) {
      const reply = await worker.tools(serverId);
      accepted(reply);
      const { tools } = JSON.parse(reply.text).result as {
        tools: { name: string; inputSchema: Record<string, unknown> }[];
      };
      expect(tools.length, serverId).toBeGreaterThan(0);
      for (const tool of tools) {
        expectObjectToolSchema(`worker-${serverId}`, tool.name, tool.inputSchema);
        if (serverId === 'openkit-generative' && tool.name === 'action_search') {
          expect(tool.inputSchema.required ?? []).not.toContain('limit');
        }
      }
    }
    await worker.finish();
    await core.stop();
  }, 180_000);

  it('(b, c) gives actionable error feedback without leaking markers, preserves /mcp check order, and recovers in one Turn', async () => {
    const { core, host } = await openWorkers(seed);
    const { administrator, owner, member, workspaceId } = seed.team;

    const adminRun = await administer(core, provider, administrator, [
      () => ({
        name: 'administration_configuration_read',
        arguments: { targetFamily: 'provider', targetId: 'provider_stand_in' },
      }),
      ([read]) => ({
        name: 'administration_configuration_propose',
        arguments: {
          targetFamily: 'provider',
          targetId: 'provider_stand_in',
          expectedRevision: read.expectedRevision,
          ...(read.readSet !== undefined ? { readSet: read.readSet } : {}),
          changes: JSON.stringify({ displayName: 'Wrong Stringified', apiKey: VALUE_MARKER }),
        },
      }),
      ([read]) => ({
        name: 'administration_configuration_propose',
        arguments: {
          targetFamily: 'provider',
          targetId: 'provider_stand_in',
          expectedRevision: read.expectedRevision,
          ...(read.readSet !== undefined ? { readSet: read.readSet } : {}),
          changes: { displayName: 'Extra' },
          [UNKNOWN_KEY_MARKER]: VALUE_MARKER,
        },
      }),
      ([read]) => ({
        name: 'administration_configuration_propose',
        arguments: {
          targetFamily: 'provider',
          targetId: 'provider_stand_in',
          expectedRevision: read.expectedRevision,
          ...(read.readSet !== undefined ? { readSet: read.readSet } : {}),
          changes: { displayName: 'Recovered Provider Name' },
        },
      }),
    ]);

    expect(adminRun.results[1]).toMatchObject({
      code: 'invalid_tool_input',
      message: expect.stringContaining('changes:'),
    });
    expect(adminRun.results[1].message).toContain('expected record, received string');
    expect(JSON.stringify(adminRun.results[1])).not.toContain(VALUE_MARKER);

    expect(adminRun.results[2]).toEqual({ code: 'invalid_tool_input', message: 'Unknown field.' });
    expect(JSON.stringify(adminRun.results[2])).not.toContain(UNKNOWN_KEY_MARKER);
    expect(JSON.stringify(adminRun.results[2])).not.toContain(VALUE_MARKER);

    expect(adminRun.results[3]).toMatchObject({
      candidate: { artifactId: expect.stringMatching(/^ar_/), artifactVersion: 1 },
      confirmation: { action: 'administration.configuration.apply' },
    });

    // Direct operation admission (operation-admission.ts parseOperationInput): markers never leak.
    const badDirect = await core.call(
      'thread.create',
      { workspaceId, name: 12345, [UNKNOWN_KEY_MARKER]: VALUE_MARKER },
      owner.session,
      randomUUID()
    );
    expect(badDirect.status).toBe(400);
    expect(badDirect.body.message).toContain('name:');
    expect(badDirect.body.message).toContain('Unknown field.');
    expect(badDirect.raw).not.toContain(UNKNOWN_KEY_MARKER);
    expect(badDirect.raw).not.toContain(VALUE_MARKER);

    // Remote MCP: bad input + preserved authorization check order (S-8).
    const { token: userToken } = await issueToken(core, administrator, member, { scope: 'user' });
    const { token: readonlyToken } = await issueToken(core, administrator, member, {
      scope: 'workspace-readonly',
      workspaceIds: [workspaceId],
    });
    const userAgent = await connectAgent(core, userToken);
    const readonlyAgent = await connectAgent(core, readonlyToken);

    const badSearch = await userAgent.use('openkit_search', {
      query: 99,
      [UNKNOWN_KEY_MARKER]: VALUE_MARKER,
    });
    expect(badSearch.refused).toBe(true);
    expect(badSearch.answer.message).toContain('query:');
    expect(badSearch.texts.join(' ')).not.toContain(UNKNOWN_KEY_MARKER);
    expect(badSearch.texts.join(' ')).not.toContain(VALUE_MARKER);

    const secretOp = await userAgent.call('token.create', {}, randomUUID());
    expect(secretOp.answer.code).toBe('mcp_secret_returning_operation');
    expect(secretOp.texts.join(' ')).not.toContain('ownerUserId');
    const personOp = await userAgent.call('provider-subscription.login-import', {}, randomUUID());
    expect(personOp.answer.code).toBe('mcp_person_only_operation');
    expect(personOp.texts.join(' ')).not.toContain('credential');
    const hiddenGoal = await readonlyAgent.use('openkit_describe', { operation: 'goal.create' });
    const missingOp = await readonlyAgent.use('openkit_describe', { operation: 'no.such-op' });
    expect(hiddenGoal.texts).toEqual(missingOp.texts);

    // Worker MCP: _discovery, openkit-work, openkit-generative, and team-tools (ajv.errorsText).
    host.worker = (turn) => turn.start();
    const worker = await workerTurn(host, await startTask(core, workspaceId, owner));
    for (const [server, toolName, args, expectedCode, expectedPart] of [
      [
        '_discovery',
        'mcp.list-tools',
        { serverId: 42, [UNKNOWN_KEY_MARKER]: VALUE_MARKER },
        'mcp-invalid-arguments',
        'serverId:',
      ],
      [
        'openkit-work',
        'work_input_request',
        { requestId: 42, prompt: VALUE_MARKER, questions: [] },
        'invalid_request',
        'requestId:',
      ],
      [
        'openkit-generative',
        'kernel_apps_create',
        { title: 42, [UNKNOWN_KEY_MARKER]: VALUE_MARKER },
        'invalid_request',
        'title:',
      ],
      [
        TEAM_SERVER,
        'echo',
        { message: 7 },
        'mcp-invalid-arguments',
        'input/message must be string',
      ],
      [
        TEAM_SERVER,
        'echo',
        { message: 'ok', [UNKNOWN_KEY_MARKER]: VALUE_MARKER },
        'mcp-invalid-arguments',
        'additional properties',
      ],
    ] as const) {
      const reply = await worker.tool(server, toolName, args);
      accepted(reply);
      const res = JSON.parse(reply.text).result;
      expect(res.isError, `${server}/${toolName}`).toBe(true);
      expect(res.structuredContent.code, `${server}/${toolName}`).toBe(expectedCode);
      expect(res.structuredContent.message, `${server}/${toolName}`).toContain(expectedPart);
      expect(reply.text, `${server}/${toolName}`).not.toContain(UNKNOWN_KEY_MARKER);
      expect(reply.text, `${server}/${toolName}`).not.toContain(VALUE_MARKER);
    }
    await worker.finish();
    await core.stop();
  }, 180_000);

  it('(d) accepts every valid proposal family against both the published wire schema (Ajv2020) and Core', async () => {
    const { core, host } = await openWorkers(seed);
    const { administrator } = seed.team;
    const failed = await startFailedGitTask(core, host);

    const proposals: Record<string, unknown>[] = [];
    const reqStart = provider.requests.length;

    const runProposal = async (
      readArgs: Record<string, unknown>,
      buildArgs: (read: Record<string, unknown>) => Record<string, unknown>
    ) => {
      const run = await administer(core, provider, administrator, [
        () => ({ name: 'administration_configuration_read', arguments: readArgs }),
        ([read]) => {
          const args = buildArgs(read);
          proposals.push(args);
          return { name: 'administration_configuration_propose', arguments: args };
        },
      ]);
      expect(run.results[1]).toMatchObject({
        candidate: { artifactId: expect.stringMatching(/^ar_/), artifactVersion: 1 },
        confirmation: { action: 'administration.configuration.apply' },
      });
    };

    await runProposal({ targetFamily: 'provider', targetId: 'provider_stand_in' }, (read) => ({
      targetFamily: 'provider',
      targetId: 'provider_stand_in',
      expectedRevision: read.expectedRevision,
      ...(read.readSet !== undefined ? { readSet: read.readSet } : {}),
      changes: { displayName: 'Provider Proposal Valid' },
    }));
    await runProposal({ targetFamily: 'gateway', targetId: 'gateway' }, (read) => ({
      targetFamily: 'gateway',
      targetId: 'gateway',
      expectedRevision: read.expectedRevision,
      ...(read.readSet !== undefined ? { readSet: read.readSet } : {}),
      changes: { defaultLogicalModelId: 'core' },
    }));
    await runProposal({ targetFamily: 'policy', targetId: 'server' }, (read) => {
      const config = read.configuration as { statements: unknown[] };
      return {
        targetFamily: 'policy',
        targetId: 'server',
        expectedRevision: read.expectedRevision,
        ...(read.readSet !== undefined ? { readSet: read.readSet } : {}),
        changes: {
          proposed: { ...config, statements: config.statements.slice(0, -1) },
          rationale: 'Verify policy proposal form.',
        },
      };
    });
    await runProposal({ targetFamily: 'agent', agentId: WORKER_AGENT }, (read) => ({
      targetFamily: 'agent',
      targetId: WORKER_AGENT,
      expectedRevision: (read.configuration as { expectedRevision: string }).expectedRevision,
      ...((read.configuration as { readSet?: unknown }).readSet !== undefined
        ? { readSet: (read.configuration as { readSet: unknown }).readSet }
        : {}),
      failure: {
        workspaceId: failed.workspaceId,
        threadId: failed.threadId,
        turnId: failed.turnId,
      },
      changes: { networkGrantId: GRANT, rules: AFTER_RULES },
    }));

    const wirePropose = wireTools(provider.requests[reqStart]!).find(
      (t) => t.name === 'administration_configuration_propose'
    )!;
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(
      wirePropose.parameters
    );
    for (const proposal of proposals) {
      expect(validate(proposal), JSON.stringify(validate.errors)).toBe(true);
    }
    await core.stop();
  }, 180_000);
});
