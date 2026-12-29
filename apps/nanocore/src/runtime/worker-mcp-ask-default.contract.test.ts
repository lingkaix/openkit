// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { serve } from '@hono/node-server';
import {
  Server as McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { resolveWorkspaceMcpServer, WorkspaceMcpServerCatalogSchema } from '@openkit/config-schema';
import {
  deriveEntityId,
  type PolicyDocumentV1,
  type PolicyExternalActionResourceV1,
} from '@openkit/protocol';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listWorkspacePermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { publishServerPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  copyRoot,
  disposeCores,
  endsWhenItsCaseEnds,
  ok,
  readStandingConfig,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  eventually,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { toolDefinitionDigest } from './tool-definition-review.js';

/*
 * Contract tests for SUP-MCP-WORKER-ASK-DEFAULT-1228 (A-POL-102, A-POL-104, A-VLT-13):
 * Worker outside MCP tools ask by default unless the administrator classified the exact tool as a
 * read in the catalog or approved an exact A-POL-102 external-action write exception.
 */

const SERVER = 'team-tool';
const WORKER_SECRET = `worker-mcp-ask-secret-${randomUUID()}`;
const PERSON_SECRET = `person-mcp-ask-secret-${randomUUID()}`;
const MESSAGE_SCHEMA = {
  type: 'object' as const,
  properties: { message: { type: 'string' as const } },
  required: ['message'],
};

const ADMIN_READ_DEF = {
  name: 'read_note',
  description: 'Read one note.',
  inputSchema: MESSAGE_SCHEMA,
};
const LIVE_WRITE_DEF = {
  name: 'write_note',
  description: 'Write one note.',
  inputSchema: MESSAGE_SCHEMA,
};
const ADMIN_DRIFTED_READ_DEF = {
  name: 'drifted_read',
  description: 'Admin classified read definition.',
  inputSchema: MESSAGE_SCHEMA,
};
const LIVE_DRIFTED_READ_DEF = {
  name: 'drifted_read',
  description: 'Server changed definition after classification.',
  inputSchema: MESSAGE_SCHEMA,
};
const SELF_READ_DEF = {
  name: 'self_read',
  description: 'Read-only helper.',
  inputSchema: MESSAGE_SCHEMA,
};

interface UpstreamStub {
  readonly url: string;
  readonly calls: {
    readonly name: string;
    readonly message: string;
    readonly auth: string | null;
  }[];
  close(): Promise<void>;
}

async function startCustomMcpStub(): Promise<UpstreamStub> {
  const calls: { readonly name: string; readonly message: string; readonly auth: string | null }[] =
    [];
  const sessions = new Map<
    string,
    { mcp: McpServer; transport: WebStandardStreamableHTTPServerTransport }
  >();
  let latestAuth: string | null = null;

  const createSession = async () => {
    const mcp = new McpServer(
      { name: 'mcp-ask-default-stub', version: '1.0.0' },
      { capabilities: { tools: {} } }
    );
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [
        ADMIN_READ_DEF,
        LIVE_WRITE_DEF,
        {
          ...SELF_READ_DEF,
          annotations: { readOnlyHint: true },
        },
        LIVE_DRIFTED_READ_DEF,
      ],
    }));
    mcp.setRequestHandler('tools/call', async (request) => {
      const name = String(request.params.name);
      const message = String(request.params.arguments?.message ?? '');
      calls.push({ name, message, auth: latestAuth });
      return { content: [{ type: 'text' as const, text: `${name}:${message}` }] };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: randomUUID,
    });
    await mcp.connect(transport);
    return { mcp, transport };
  };

  const app = new Hono();
  app.all('/mcp', async (c) => {
    latestAuth = c.req.header('authorization') ?? null;
    const body =
      c.req.method === 'POST'
        ? await c.req.raw
            .clone()
            .json()
            .catch(() => null)
        : null;
    const sessionId = c.req.header('mcp-session-id');
    const session = sessionId
      ? sessions.get(sessionId)
      : body && typeof body === 'object' && 'method' in body && body.method === 'initialize'
        ? await createSession()
        : undefined;
    if (!session) return new Response('Unknown MCP session.', { status: 404 });
    const response = await session.transport.handleRequest(c.req.raw);
    if (
      body?.method === 'tools/call' &&
      body.params?.name === 'write_note' &&
      body.params.arguments?.message === 'lost-confirmation'
    )
      return new Response(null, { status: 504 });
    const outSessionId = response.headers.get('mcp-session-id');
    if (outSessionId) sessions.set(outSessionId, session);
    if (c.req.method === 'DELETE' && sessionId) sessions.delete(sessionId);
    return response;
  });

  let http: HttpServer | undefined;
  await new Promise<void>((resolve) => {
    http = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () =>
      resolve()
    ) as HttpServer;
  });
  const activeHttp = http!;
  const address = activeHttp.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind MCP stub.');

  const stub: UpstreamStub = {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    close: async () => {
      await Promise.all(
        [...sessions.values()].map(({ mcp }) => mcp.close().catch(() => undefined))
      );
      if (!activeHttp.listening) return;
      await new Promise<void>((resolve) => activeHttp.close(() => resolve()));
    },
  };
  endsWhenItsCaseEnds(
    'Custom MCP stub',
    () => activeHttp.listening,
    () => stub.close()
  );
  return stub;
}

let upstream: UpstreamStub;
let provider: ModelProvider;
let seed: WorkerSeed;
let workerGrantId: string;
let personGrantId: string;
let connectionDigest: string;
const writeActionVersion = `sha256:${toolDefinitionDigest(LIVE_WRITE_DEF)}`;

beforeAll(async () => {
  upstream = await startCustomMcpStub();
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  seed.needHost();
  const { dataRoot, administrator } = seed.team;

  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const operator = await openOperator(core, administrator);
  const { mcpId } = await registerTool(core, operator, { kind: 'server' }, upstream.url);

  const { referenceId: workerRef } = ok(
    await core.call('vault.server-mcp-secret-create', { material: WORKER_SECRET }, operator)
  );
  ({ grantId: workerGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId: workerRef, destination: new URL(upstream.url).origin },
      operator
    )
  ));

  const { referenceId: personRef } = ok(
    await core.call('vault.server-mcp-secret-create', { material: PERSON_SECRET }, operator)
  );
  ({ grantId: personGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      {
        referenceId: personRef,
        actionMcpTarget: {
          serverId: mcpId,
          endpoint: upstream.url,
          slot: 'token',
        },
      },
      operator
    )
  ));

  const { entry, revision } = ok(
    await core.call('administration.server-mcp-read', { mcpId }, operator)
  );
  const allowedTools = ['read_note', 'write_note', 'self_read', 'drifted_read'];
  const credentialBindings = [
    {
      slot: 'token',
      vaultGrantId: workerGrantId,
      sink: { kind: 'header' as const, name: 'Authorization' },
      presentation: 'bearer' as const,
    },
  ];
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId,
        expectedRevision: revision,
        bindingRevision: entry.bindingRevision,
        allowedTools,
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings,
        personActions: {
          tools: [
            { name: 'read_note', effect: 'read', definition: ADMIN_READ_DEF },
            { name: 'drifted_read', effect: 'read', definition: ADMIN_DRIFTED_READ_DEF },
          ],
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: personGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
        },
      },
      operator
    )
  );
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  };
  const currentAgent = await readStandingConfig(core, administrator.session, agentKey);
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    { ...currentAgent.document, mcp: [{ id: SERVER }] },
    currentAgent,
    `Attach MCP server ${SERVER} to ${WORKER_AGENT}`
  );
  await core.stop();

  const effectiveCatalog = WorkspaceMcpServerCatalogSchema.parse({
    schemaVersion: 1,
    servers: [
      {
        id: SERVER,
        scope: 'server',
        enabled: true,
        transport: { kind: 'http', endpoint: upstream.url, headers: {} },
        credentialBindings,
        allowedTools,
        timeoutMs: 10_000,
        schemaPolicy: 'tracking',
        pinnedSchemaSnapshotId: null,
        packageRootDigest: null,
      },
    ],
  });
  connectionDigest = resolveWorkspaceMcpServer({
    catalog: effectiveCatalog,
    serverId: SERVER,
  }).catalogDigest;
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close().catch(() => undefined);
});

const resultOf = ({ text }: { readonly text: string }) => JSON.parse(text).result;

async function callTeamTool(
  turn: WorkerTurn,
  toolName: string,
  message: string,
  protocolId?: string | number
) {
  const reply = await turn.tool(SERVER, toolName, { message }, protocolId);
  accepted(reply);
  expect(reply.text).not.toContain(WORKER_SECRET);
  return resultOf(reply);
}

async function seedWithStatements(statements: PolicyDocumentV1['statements']): Promise<WorkerSeed> {
  const { workspaceId, administrator } = seed.team;
  const dataRoot = await copyRoot(seed.team.dataRoot);
  try {
    await publishServerPolicy(dataRoot, administrator.userId, {
      schemaVersion: 1,
      statements,
    });
  } finally {
    await shutdownCoreStorageClient(dataRoot);
  }
  return { ...seed, team: { ...seed.team, dataRoot, workspaceId } };
}

function makeWriteException(
  overrides: {
    readonly id?: string;
    readonly authorId?: string;
    readonly subjects?: readonly { readonly kind: 'human'; readonly id: string }[];
    readonly workspaceId?: string;
    readonly resource?: Partial<PolicyExternalActionResourceV1>;
    readonly notAfter?: string;
  } = {}
): PolicyDocumentV1['statements'][number] {
  const wsId = overrides.workspaceId ?? seed.team.workspaceId;
  const authorId = overrides.authorId ?? seed.team.administrator.userId;
  return {
    id: overrides.id ?? 'allow-team-write',
    kind: 'permission',
    state: 'active',
    effect: 'allow',
    grant: { kind: 'ordinary' },
    author: { kind: 'human', id: authorId },
    authority: { kind: 'human', userId: authorId },
    authoredAt: '2026-12-27T00:00:00.000Z',
    lifetime: {
      anchor: { owner: { kind: 'workspace', workspaceId: wsId }, kind: 'workspace', id: wsId },
      ...(overrides.notAfter ? { notAfter: overrides.notAfter } : {}),
    },
    scope: {
      subjects: [...(overrides.subjects ?? [{ kind: 'human', id: seed.team.owner.userId }])],
      actions: ['action.execute'],
      resources: [
        {
          kind: 'external-action',
          workspaceId: wsId,
          actionOrigin: 'mcp',
          connectionId: connectionDigest,
          actionId: 'write_note',
          actionVersion: writeActionVersion,
          ...overrides.resource,
        },
      ],
    },
  };
}

describe('Worker outside MCP default-ask and A-POL-102 exception contract (SUP-MCP-WORKER-ASK-DEFAULT-1228)', () => {
  it('asks by default on unmarked outside MCP tools with zero contact before approval, runs once after approval across restart, and keeps internal Core tools distinct', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);

    // Internal Core tool runs directly without outside-MCP default-ask.
    const peerListReply = await turn.tool('openkit-work', 'work_peer_list', {});
    accepted(peerListReply);
    expect(resultOf(peerListReply).isError).not.toBe(true);

    const before = upstream.calls.length;
    const pending = await callTeamTool(turn, 'write_note', 'unmarked-default', 'w-1');
    expect(pending).toMatchObject({
      isError: true,
      structuredContent: {
        status: 'pending-approval',
        requestId: expect.any(String),
      },
    });
    expect(upstream.calls.slice(before)).toEqual([]);

    const approvalRequestId = pending.structuredContent.requestId as string;

    // Finish the Turn cleanly, then restart Core; the pending team-tool approval survives and executes once on grant.
    accepted(await turn.finish());
    await endOfTask(core, host, task, owner);
    const dataRoot = core.dataRoot;
    await core.stop();
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const respondRequestId = randomUUID();
    const granted = ok(
      await restarted.call(
        'approval.respond',
        { ...task, approvalRequestId, decision: 'granted', requestId: respondRequestId },
        owner.session,
        respondRequestId
      )
    );
    expect(granted).toMatchObject({
      id: approvalRequestId,
      status: 'granted',
    });
    expect(upstream.calls.slice(before)).toEqual([
      { name: 'write_note', message: 'unmarked-default', auth: `Bearer ${WORKER_SECRET}` },
    ]);

    // Repeating the same approval response does not contact the upstream server a second time.
    ok(
      await restarted.call(
        'approval.respond',
        { ...task, approvalRequestId, decision: 'granted', requestId: respondRequestId },
        owner.session,
        respondRequestId
      )
    );
    expect(upstream.calls.slice(before)).toHaveLength(1);

    // Decision evidence records the approval-bound execution decision.
    await restarted.stop();
    const decisions = await listWorkspacePermissionDecisionsOffMain(
      dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const approvedDecision = decisions.find((row) => row.approvalId === approvalRequestId);
    expect(approvedDecision).toMatchObject({
      action: 'tool.use',
      result: 'allow',
      enforcementPoint: 'approval.respond',
      reasonCode: 'mcp_approval_grant_reauthorized',
    });
    await shutdownCoreStorageClient(dataRoot);
  }, 60_000);

  it('reports an unconfirmed write once when a gateway timeout follows execution', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    const before = upstream.calls.length;
    const pending = await callTeamTool(turn, 'write_note', 'lost-confirmation', 'timeout-write');
    expect(pending.structuredContent.status).toBe('pending-approval');
    const approvalRequestId = pending.structuredContent.requestId as string;
    expect(upstream.calls).toHaveLength(before);
    accepted(await turn.finish());
    await endOfTask(core, host, task, owner);

    const requestId = randomUUID();
    const grant = { ...task, approvalRequestId, decision: 'granted', requestId };
    ok(await core.call('approval.respond', grant, owner.session, requestId));
    ok(await core.call('approval.respond', grant, owner.session, requestId));
    const next = await eventually(
      'the outcome of the approved write',
      async () =>
        host.turns.find(
          ({ lineage }) => lineage.threadId === task.threadId && lineage.turnId !== task.turnId
        ),
      host
    );
    const { capabilityCalls } = ok(await core.call('usage.read', { workspaceId }, owner.session));
    expect(upstream.calls.slice(before)).toMatchObject([
      { name: 'write_note', message: 'lost-confirmation' },
    ]);
    expect(capabilityCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'denied', errorCode: 'approval_required' }),
        expect.objectContaining({
          id: deriveEntityId('cap', ['pending', approvalRequestId]),
          status: 'unknown',
          errorCode: 'outcome_unknown',
        }),
      ])
    );
    expect(next.input).toContain(approvalRequestId);
    expect(next.input).toContain('"disposition":"outcome-unknown"');
    expect(next.input).toContain('"reason":"outcome_unknown"');
    accepted(await next.consume(next.input));
    accepted(await next.finish());
  });

  it('sends zero upstream contact after access withdrawal or Vault grant revocation', async () => {
    const { workspaceId, administrator, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, member);
    const turn = await workerTurn(host, task);

    const before = upstream.calls.length;
    const pending = await callTeamTool(turn, 'write_note', 'withdraw-before-approve', 'wd-1');
    expect(pending).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    const approvalRequestId = pending.structuredContent.requestId as string;
    expect(upstream.calls.slice(before)).toEqual([]);

    // Remove the responsible member before the administrator attempts to grant the pending request.
    await removeMember(core, workspaceId, administrator, member);
    const respondRequestId = randomUUID();
    const response = await core.call(
      'approval.respond',
      { ...task, approvalRequestId, decision: 'granted', requestId: respondRequestId },
      administrator.session,
      respondRequestId
    );
    expect(response.status, response.raw).toBe(409);
    expect(upstream.calls.slice(before)).toEqual([]);

    // Release the single-slot Host before starting the owner's Turn.
    accepted(await turn.finish());
    await endOfTask(core, host, task, administrator);

    // Revoking the Worker Vault grant blocks even an administrator-classified read tool at contact.
    const { owner } = seed.team;
    const ownerTask = await startTask(core, workspaceId, owner);
    const ownerTurn = await workerTurn(host, ownerTask);
    const operator = await openOperator(core, administrator);
    ok(await core.call('vault.server-mcp-grant-revoke', { grantId: workerGrantId }, operator));
    const afterRevoke = await callTeamTool(ownerTurn, 'read_note', 'after-grant-revoke', 'gr-1');
    expect(afterRevoke.isError).toBe(true);
    expect(upstream.calls.slice(before)).toEqual([]);
  }, 60_000);

  it('requires approval for self-declared readOnlyHint tools and drifted read definitions, while allowing matching administrator-classified reads unless Policy restricts them', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);

    const before = upstream.calls.length;

    // 1. Self-declared readOnlyHint alone STILL asks with zero contact.
    const selfRead = await callTeamTool(turn, 'self_read', 'self-declared', 'sr-1');
    expect(selfRead).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    expect(upstream.calls.slice(before)).toEqual([]);

    // 2. Drifted server definition (differs from admin personActions definition) STILL asks.
    const drifted = await callTeamTool(turn, 'drifted_read', 'drifted', 'dr-1');
    expect(drifted).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    expect(upstream.calls.slice(before)).toEqual([]);

    // 3. Matching administrator-classified read runs directly without asking.
    const knownRead = await callTeamTool(turn, 'read_note', 'trusted-read', 'kr-1');
    expect(knownRead).toEqual({ content: [{ type: 'text', text: 'read_note:trusted-read' }] });
    expect(upstream.calls.slice(before)).toEqual([
      { name: 'read_note', message: 'trusted-read', auth: `Bearer ${WORKER_SECRET}` },
    ]);

    // 4. Reclassifying read_note back to write makes it ask again with zero contact.
    const operator = await openOperator(core, seed.team.administrator);
    const { entry, revision } = ok(
      await core.call('administration.server-mcp-read', { mcpId: SERVER }, operator)
    );
    ok(
      await core.call(
        'administration.server-mcp-update-binding',
        {
          mcpId: SERVER,
          expectedRevision: revision,
          bindingRevision: entry.bindingRevision,
          allowedTools: ['read_note', 'write_note', 'self_read', 'drifted_read'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
          credentialBindings: [
            {
              slot: 'token',
              vaultGrantId: workerGrantId,
              sink: { kind: 'header', name: 'Authorization' },
              presentation: 'bearer',
            },
          ],
          personActions: {
            tools: [{ name: 'read_note', effect: 'write', definition: ADMIN_READ_DEF }],
            credentialBindings: [
              {
                slot: 'token',
                vaultGrantId: personGrantId,
                sink: { kind: 'header', name: 'Authorization' },
                presentation: 'bearer',
              },
            ],
          },
        },
        operator
      )
    );
    const beforeReclassified = upstream.calls.length;
    const reclassified = await callTeamTool(turn, 'read_note', 'now-write', 'kr-2');
    expect(reclassified).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    expect(upstream.calls.slice(beforeReclassified)).toEqual([]);

    // 5. action.read require_approval Policy statement forces even a known read to ask.
    const readRestrictedSeed = await seedWithStatements([
      {
        id: 'approve-all-reads',
        kind: 'permission',
        state: 'active',
        effect: 'require_approval',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: seed.team.administrator.userId },
        authority: { kind: 'human', userId: seed.team.administrator.userId },
        authoredAt: '2026-12-27T00:00:00.000Z',
        lifetime: {
          anchor: {
            owner: { kind: 'workspace', workspaceId },
            kind: 'workspace',
            id: workspaceId,
          },
        },
        scope: {
          subjects: [{ kind: 'human', id: owner.userId }],
          actions: ['action.read'],
          resources: [
            {
              kind: 'container',
              container: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
          ],
        },
      },
    ]);
    const restricted = await openWorkers(readRestrictedSeed);
    restricted.host.worker = (t) => t.start();
    const rTask = await startTask(restricted.core, workspaceId, owner);
    const rTurn = await workerTurn(restricted.host, rTask);
    const beforeRestricted = upstream.calls.length;
    const restrictedRead = await callTeamTool(rTurn, 'read_note', 'restricted-read', 'rr-1');
    expect(restrictedRead).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    expect(upstream.calls.slice(beforeRestricted)).toEqual([]);
  }, 60_000);

  it('skips the default write question ONLY on an exact A-POL-102 external-action exception and rejects near misses and stronger restrictions', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;

    // 1. Exact match allows write_note without asking and records the exception in PermissionDecision.
    const exactSeed = await seedWithStatements([makeWriteException()]);
    const exactRun = await openWorkers(exactSeed);
    exactRun.host.worker = (t) => t.start();
    const ownerTask = await startTask(exactRun.core, workspaceId, owner);
    const ownerTurn = await workerTurn(exactRun.host, ownerTask);
    const beforeExact = upstream.calls.length;
    const exactReply = await callTeamTool(ownerTurn, 'write_note', 'exact-exception', 'ex-1');
    expect(exactReply).toEqual({ content: [{ type: 'text', text: 'write_note:exact-exception' }] });
    expect(upstream.calls.slice(beforeExact)).toEqual([
      { name: 'write_note', message: 'exact-exception', auth: `Bearer ${WORKER_SECRET}` },
    ]);
    accepted(await ownerTurn.finish());
    await endOfTask(exactRun.core, exactRun.host, ownerTask, owner);

    // 2. Near miss: different person (member is not named by owner's exception) STILL asks.
    const memberTask = await startTask(exactRun.core, workspaceId, member);
    const memberTurn = await workerTurn(exactRun.host, memberTask);
    const beforeMember = upstream.calls.length;
    const memberReply = await callTeamTool(memberTurn, 'write_note', 'wrong-person', 'ex-2');
    expect(memberReply).toMatchObject({
      isError: true,
      structuredContent: { status: 'pending-approval' },
    });
    expect(upstream.calls.slice(beforeMember)).toEqual([]);

    const exactDataRoot = exactRun.core.dataRoot;
    await exactRun.core.stop();
    const decisions = await listWorkspacePermissionDecisionsOffMain(
      exactDataRoot,
      workspaceId,
      CORE_CALLER
    );
    expect(
      decisions.some(
        (d) =>
          d.result === 'allow' &&
          d.evaluatedRules?.entries.some(
            (entry) => entry.statementId === 'allow-team-write' && entry.role === 'decided'
          )
      )
    ).toBe(true);
    await shutdownCoreStorageClient(exactDataRoot);

    // 3. Near misses: wrong actionVersion, wrong connectionId, expired notAfter, author lost admin authority, or stronger require_approval.
    const nearMissCases: readonly [string, PolicyDocumentV1['statements']][] = [
      [
        'wrong actionVersion',
        [makeWriteException({ resource: { actionVersion: `sha256:${'b'.repeat(64)}` } })],
      ],
      [
        'wrong connectionId',
        [makeWriteException({ resource: { connectionId: `sha256:${'d'.repeat(64)}` } })],
      ],
      ['expired notAfter', [makeWriteException({ notAfter: '2020-01-01T00:00:00.000Z' })]],
      [
        'non-admin author cannot activate write exception (A-POL-93)',
        [makeWriteException({ authorId: owner.userId })],
      ],
      [
        'stronger require_approval beats exception',
        [
          makeWriteException(),
          {
            id: 'require-write-approval',
            kind: 'permission',
            state: 'active',
            effect: 'require_approval',
            grant: { kind: 'ordinary' },
            author: { kind: 'human', id: administrator.userId },
            authority: { kind: 'human', userId: administrator.userId },
            authoredAt: '2026-12-27T00:00:00.000Z',
            lifetime: {
              anchor: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
            scope: {
              subjects: [{ kind: 'human', id: owner.userId }],
              actions: ['action.execute'],
              resources: [
                {
                  kind: 'container',
                  container: {
                    owner: { kind: 'workspace', workspaceId },
                    kind: 'workspace',
                    id: workspaceId,
                  },
                },
              ],
            },
          },
        ],
      ],
    ];

    for (const [label, statements] of nearMissCases) {
      const missSeed = await seedWithStatements(statements);
      const missRun = await openWorkers(missSeed);
      missRun.host.worker = (t) => t.start();
      const missTask = await startTask(missRun.core, workspaceId, owner);
      const missTurn = await workerTurn(missRun.host, missTask);
      const beforeMiss = upstream.calls.length;
      const reply = await callTeamTool(missTurn, 'write_note', label, `nm-${label}`);
      expect(reply, label).toMatchObject({
        isError: true,
        structuredContent: { status: 'pending-approval' },
      });
      expect(upstream.calls.slice(beforeMiss), label).toEqual([]);
      await eventually('core stop', async () => {
        await missRun.core.stop();
        return true;
      });
    }
  }, 120_000);
});
