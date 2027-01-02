// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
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
  firstRun,
  openWorkers,
  scheduleWork,
  seedWorkers,
  toolResult,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';

/*
 * Real-use scheduled Worker MCP server path (A-POL-39, A-POL-104, A-PRT-73, A-VLT-17, A-VLT-28,
 * A-SBX-60, SUP-MCP-WORKER-ASK-DEFAULT-1228): an administrator connects a keyed HTTP MCP server
 * for Workers, a non-owner member's schedule reads through it, write calls require that member's
 * single approval with and without an explicit require_approval Policy rule, losing Workspace
 * access stops both waiting writes and subsequent schedule occurrences with zero external contact,
 * and a Workspace-registered MCP server with two gateway-only Workspace Vault credentials delivers
 * both headers, reflects vault.secret-rotate immediately without rebinding, and never exposes
 * either credential to the Worker.
 */

const SERVER = 'team-tool';
const WORKSPACE_SERVER = 'workspace-team-tool';
const READ_TOOL = 'read_report';
const WRITE_TOOL = 'write_entry';
const WORKER_SECRET = `fixture-worker-mcp-secret-${randomUUID()}`;
const PERSON_SECRET = `fixture-person-mcp-secret-${randomUUID()}`;
const WORKSPACE_API_KEY = `fixture-workspace-api-key-${randomUUID()}`;
const WORKSPACE_SESSION_V1 = `fixture-workspace-session-v1-${randomUUID()}`;
const WORKSPACE_SESSION_V2 = `fixture-workspace-session-v2-${randomUUID()}`;

const MESSAGE_SCHEMA = {
  type: 'object' as const,
  properties: { message: { type: 'string' as const } },
  required: ['message'],
};

interface ReceivedCall {
  readonly name: string;
  readonly arguments: { readonly message: string };
}

let upstream: McpHttpStub;
const received: ReceivedCall[] = [];
let provider: ModelProvider;
let seed: WorkerSeed;

function callsFor(toolName: string, mark: string): ReceivedCall[] {
  return received.filter(
    ({ name, arguments: { message } }) => name === toolName && message === mark
  );
}

function bearerHeadersSince(startIndex: number): (string | null)[] {
  return upstream.observedHeaders.slice(startIndex).map((headers) => headers.get('authorization'));
}

async function addRequireApprovalRule(core: Core, toolName: string): Promise<void> {
  const { workspaceId, administrator, member } = seed.team;
  const human = ({ userId: id }: Person) => ({ kind: 'human', id });
  const anchor = { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId };
  const statement = {
    id: `require-approval-${toolName}`,
    kind: 'permission',
    state: 'active',
    effect: 'require_approval',
    grant: { kind: 'ordinary' },
    author: human(administrator),
    authority: { kind: 'human', userId: administrator.userId },
    authoredAt: '2026-12-28T00:00:00.000Z',
    scope: {
      subjects: [human(member)],
      actions: ['tool.use'],
      resources: [
        {
          kind: 'mcp-tool',
          workspaceId,
          serverId: SERVER,
          toolName,
        },
      ],
    },
    lifetime: { anchor },
  };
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
  return core.call(
    'approval.respond',
    { ...task, approvalRequestId, decision, requestId },
    session,
    requestId
  );
}

beforeAll(async () => {
  upstream = await createMcpHttpStub({
    toolNames: [READ_TOOL, WRITE_TOOL],
    recordEffect: (call) => {
      received.push(call as ReceivedCall);
    },
  });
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
  const { grantId: workerGrantId } = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId: workerRef, destination: new URL(upstream.url).origin },
      operator
    )
  );

  // Supply the administrator's read classification for READ_TOOL in the existing binding form
  // (`personActions.tools[].effect = 'read'`; slot parity requires a matching person grant).
  const { referenceId: personRef } = ok(
    await core.call('vault.server-mcp-secret-create', { material: PERSON_SECRET }, operator)
  );
  const { grantId: personGrantId } = ok(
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
  );

  const { entry, readSet } = ok(
    await core.call('administration.server-mcp-read', { mcpId }, operator)
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId,
        expectedReadSet: readSet,
        bindingRevision: entry.bindingRevision,
        allowedTools: [READ_TOOL, WRITE_TOOL],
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
          tools: [
            {
              name: READ_TOOL,
              effect: 'read',
              definition: { name: READ_TOOL, inputSchema: MESSAGE_SCHEMA },
            },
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
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close().catch(() => undefined);
});

describe('scheduled Worker using an administrator-connected HTTP MCP server', () => {
  it('A-POL-39, A-POL-104, A-VLT-17: reads through the MCP server for a non-owner member with the Worker key and exact calls', async () => {
    const { workspaceId, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();

    const schedule = await scheduleWork(
      core,
      workspaceId,
      member,
      new Date(Date.now() + 800).toISOString()
    );
    const task = await firstRun(core, workspaceId, member, schedule);
    const turn = await workerTurn(host, task);

    try {
      accepted(await turn.tools(SERVER));
      const mark1 = `read-1-${randomUUID()}`;
      const mark2 = `read-2-${randomUUID()}`;
      const headersBefore = upstream.observedHeaders.length;

      toolResult(await turn.tool(SERVER, READ_TOOL, { message: mark1 }, 'read-1'));
      toolResult(await turn.tool(SERVER, READ_TOOL, { message: mark2 }, 'read-2'));

      expect(callsFor(READ_TOOL, mark1)).toEqual([
        { name: READ_TOOL, arguments: { message: mark1 } },
      ]);
      expect(callsFor(READ_TOOL, mark2)).toEqual([
        { name: READ_TOOL, arguments: { message: mark2 } },
      ]);
      const authHeaders = bearerHeadersSince(headersBefore);
      expect(authHeaders.length).toBeGreaterThan(0);
      for (const header of authHeaders) {
        expect(header).toBe(`Bearer ${WORKER_SECRET}`);
      }
      expect(await requestsIn(core, task, member)).toEqual([]);
    } finally {
      accepted(await turn.finish());
      await endOfTask(core, host, task, member);
    }
  }, 180_000);

  it('A-PRT-73, A-POL-104: with a require_approval rule, a write asks only that member once, runs once on approval, and sends nothing on replay or refusal', async () => {
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    await addRequireApprovalRule(core, READ_TOOL);
    await addRequireApprovalRule(core, WRITE_TOOL);
    host.worker = (turn) => turn.start();

    const schedule = await scheduleWork(
      core,
      workspaceId,
      member,
      new Date(Date.now() + 800).toISOString()
    );
    const task = await firstRun(core, workspaceId, member, schedule);
    const turn = await workerTurn(host, task);

    try {
      accepted(await turn.tools(SERVER));

      // Explicit require_approval also gates a classified read that otherwise runs without approval.
      const readApproveMark = `read-approve-${randomUUID()}`;
      accepted(await turn.tool(SERVER, READ_TOOL, { message: readApproveMark }, 'read-approve'));
      const readRequests = await requestsIn(core, task, member);
      expect(readRequests).toHaveLength(1);
      const [readApprovalId] = readRequests;
      expect(callsFor(READ_TOOL, readApproveMark)).toEqual([]);
      ok(await decide(core, task, readApprovalId!, member, 'granted'));
      expect(callsFor(READ_TOOL, readApproveMark)).toEqual([
        { name: READ_TOOL, arguments: { message: readApproveMark } },
      ]);

      // Approved write: asked once, 0 sent before answer, 1 sent after, 0 on replay.
      const approveMark = `write-approve-${randomUUID()}`;
      const headersBefore = upstream.observedHeaders.length;
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: approveMark }, 'write-approve'));
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: approveMark }, 'write-approve'));

      const requests = (await requestsIn(core, task, member)).filter((id) => id !== readApprovalId);
      expect(requests).toHaveLength(1);
      const [approvalRequestId] = requests;
      expect(approvalRequestId).toBeTruthy();

      const memberAttention = ok(
        await core.call('attention.list', { workspaceId }, member.session)
      );
      const ownerAttention = ok(await core.call('attention.list', { workspaceId }, owner.session));
      expect(
        memberAttention.items.filter(
          (item: { source?: { approvalRequestId?: string } }) =>
            item.source?.approvalRequestId === approvalRequestId
        )
      ).toHaveLength(1);
      expect(
        ownerAttention.items.filter(
          (item: { source?: { approvalRequestId?: string } }) =>
            item.source?.approvalRequestId === approvalRequestId
        )
      ).toEqual([]);

      expect((await decide(core, task, approvalRequestId!, owner, 'granted')).status).not.toBe(200);
      expect(callsFor(WRITE_TOOL, approveMark)).toEqual([]);

      const approveDecisionId = randomUUID();
      ok(await decide(core, task, approvalRequestId!, member, 'granted', approveDecisionId));
      const expectedOnce = [{ name: WRITE_TOOL, arguments: { message: approveMark } }];
      expect(callsFor(WRITE_TOOL, approveMark)).toEqual(expectedOnce);
      const authHeaders = bearerHeadersSince(headersBefore);
      expect(authHeaders.length).toBeGreaterThan(0);
      for (const header of authHeaders) {
        expect(header).toBe(`Bearer ${WORKER_SECRET}`);
      }

      // Replays send nothing more.
      ok(await decide(core, task, approvalRequestId!, member, 'granted', approveDecisionId));
      await decide(core, task, approvalRequestId!, member, 'granted');
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: approveMark }, 'write-approve'));
      expect(callsFor(WRITE_TOOL, approveMark)).toEqual(expectedOnce);

      // Refused write: asked once, 0 sent before or after refusal.
      const denyMark = `write-deny-${randomUUID()}`;
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: denyMark }, 'write-deny'));
      const afterSecond = await requestsIn(core, task, member);
      const denyRequestId = afterSecond.find(
        (id) => id !== readApprovalId && id !== approvalRequestId
      );
      expect(denyRequestId).toBeTruthy();
      expect(callsFor(WRITE_TOOL, denyMark)).toEqual([]);

      ok(await decide(core, task, denyRequestId!, member, 'denied'));
      expect((await decide(core, task, denyRequestId!, member, 'granted')).status).not.toBe(200);
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: denyMark }, 'write-deny'));
      expect(callsFor(WRITE_TOOL, denyMark)).toEqual([]);
    } finally {
      accepted(await turn.finish());
      await endOfTask(core, host, task, member);
    }
  }, 180_000);

  it('SUP-MCP-WORKER-ASK-DEFAULT-1228: without a require_approval rule, a write still asks only that member once and sends once after approval', async () => {
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();

    const schedule = await scheduleWork(
      core,
      workspaceId,
      member,
      new Date(Date.now() + 800).toISOString()
    );
    const task = await firstRun(core, workspaceId, member, schedule);
    const turn = await workerTurn(host, task);

    try {
      accepted(await turn.tools(SERVER));

      const defaultMark = `write-default-${randomUUID()}`;
      const headersBefore = upstream.observedHeaders.length;
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: defaultMark }, 'write-default'));

      // Nothing may reach the MCP server before the member approves.
      expect(callsFor(WRITE_TOOL, defaultMark)).toEqual([]);
      const requests = await requestsIn(core, task, member);
      expect(requests).toHaveLength(1);
      const [approvalRequestId] = requests;
      expect(approvalRequestId).toBeTruthy();

      const memberAttention = ok(
        await core.call('attention.list', { workspaceId }, member.session)
      );
      const ownerAttention = ok(await core.call('attention.list', { workspaceId }, owner.session));
      expect(
        memberAttention.items.filter(
          (item: { source?: { approvalRequestId?: string } }) =>
            item.source?.approvalRequestId === approvalRequestId
        )
      ).toHaveLength(1);
      expect(
        ownerAttention.items.filter(
          (item: { source?: { approvalRequestId?: string } }) =>
            item.source?.approvalRequestId === approvalRequestId
        )
      ).toEqual([]);

      expect((await decide(core, task, approvalRequestId!, owner, 'granted')).status).not.toBe(200);
      expect(callsFor(WRITE_TOOL, defaultMark)).toEqual([]);

      const approveDecisionId = randomUUID();
      ok(await decide(core, task, approvalRequestId!, member, 'granted', approveDecisionId));
      const expectedOnce = [{ name: WRITE_TOOL, arguments: { message: defaultMark } }];
      expect(callsFor(WRITE_TOOL, defaultMark)).toEqual(expectedOnce);
      const authHeaders = bearerHeadersSince(headersBefore);
      expect(authHeaders.length).toBeGreaterThan(0);
      for (const header of authHeaders) {
        expect(header).toBe(`Bearer ${WORKER_SECRET}`);
      }

      ok(await decide(core, task, approvalRequestId!, member, 'granted', approveDecisionId));
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: defaultMark }, 'write-default'));
      expect(callsFor(WRITE_TOOL, defaultMark)).toEqual(expectedOnce);
    } finally {
      accepted(await turn.finish());
      await endOfTask(core, host, task, member);
    }
  }, 180_000);

  it('A-POL-39, A-POL-104: when the scheduled member loses Workspace access, a waiting write and the next schedule occurrence send nothing', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    await addRequireApprovalRule(core, WRITE_TOOL);
    host.worker = (turn) => turn.start();

    const threadId: string = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Scheduled MCP work', visibility: 'workspace' },
        member.session
      )
    ).id;
    const { id: automationId, revision } = ok(
      await core.call(
        'automation.create',
        {
          workspaceId,
          threadId,
          name: 'Recurring MCP sync',
          prompt: 'Run the scheduled MCP check.',
          intervalSeconds: 5,
          agentId: WORKER_AGENT,
        },
        member.session
      )
    );
    ok(
      await core.call(
        'automation.update',
        {
          automationId,
          expectedRevision: revision,
          status: 'active',
          scheduledAt: new Date(Date.now() + 800).toISOString(),
        },
        member.session
      )
    );

    const task = await firstRun(core, workspaceId, member, { automationId, threadId });
    const turn = await workerTurn(host, task);
    const revokedMark = `write-revoked-${randomUUID()}`;
    let approvalRequestId: string | undefined;

    try {
      accepted(await turn.tools(SERVER));
      accepted(await turn.tool(SERVER, WRITE_TOOL, { message: revokedMark }, 'write-revoked'));
      const requests = await requestsIn(core, task, member);
      expect(requests).toHaveLength(1);
      [approvalRequestId] = requests;
      expect(callsFor(WRITE_TOOL, revokedMark)).toEqual([]);

      // Member loses Workspace access while the write is waiting and the schedule stays active.
      await removeMember(core, workspaceId, owner, member);

      const adminReply = await decide(core, task, approvalRequestId!, administrator, 'granted');
      expect(adminReply.status, adminReply.raw).toBe(409);
      const ownerReply = await decide(core, task, approvalRequestId!, owner, 'granted');
      expect(ownerReply.status).not.toBe(200);
      expect(callsFor(WRITE_TOOL, revokedMark)).toEqual([]);
    } finally {
      accepted(await turn.finish());
      await endOfTask(core, host, task, owner);
    }

    const callsBeforeNextOccurrence = received.length;
    await expect
      .poll(
        async () =>
          ok(await core.call('automation.history', { automationId }, owner.session)).items.some(
            (entry: { kind?: string; record?: { state?: string } }) =>
              entry.kind === 'occurrence' && entry.record?.state === 'admission-failed'
          ),
        { timeout: 30_000 }
      )
      .toBe(true);

    expect(host.turns).toHaveLength(1);
    expect(received.length).toBe(callsBeforeNextOccurrence);
    expect(callsFor(WRITE_TOOL, revokedMark)).toEqual([]);
  }, 180_000);

  it('A-VLT-17, A-VLT-28, A-SBX-60, SUP-MCP-WORKER-ASK-DEFAULT-1228: a Workspace MCP server shares two Workspace Vault secrets across Worker and person grants, follows vault.secret-rotate for both without rebinding, runs marked read unasked, asks on unmarked tool, and never exposes either value to the Worker', async () => {
    const wsReceived: ReceivedCall[] = [];
    const wsUpstream = await createMcpHttpStub({
      toolNames: [READ_TOOL, WRITE_TOOL],
      recordEffect: (call) => {
        wsReceived.push(call as ReceivedCall);
      },
    });

    try {
      const { workspaceId, administrator, member } = seed.team;
      const { core, host } = await openWorkers(seed);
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
        {
          ...currentAgent.document,
          mcp: [{ id: SERVER }, { id: WORKSPACE_SERVER }],
        },
        currentAgent,
        `Attach Workspace MCP server ${WORKSPACE_SERVER} to ${WORKER_AGENT}`
      );
      host.worker = (turn) => turn.start();

      const operator = await openOperator(core, administrator);
      const { readSet: catalogSet } = ok(
        await core.call('catalog.read', { workspaceId }, operator)
      );
      const created = ok(
        await core.call(
          'catalog.mcp-create',
          {
            workspaceId,
            id: WORKSPACE_SERVER,
            displayName: 'Workspace team tool',
            allowedTools: [],
            declaration: { kind: 'http', endpoint: wsUpstream.url },
            expectedReadSet: catalogSet,
          },
          operator
        )
      ) as { entry: { id: string; bindingRevision: number } };

      const destination = new URL(wsUpstream.url).origin;
      const { referenceId: apiKeyRefId } = ok(
        await core.call(
          'vault.secret-create',
          {
            workspaceId,
            secretKind: 'api-key',
            material: WORKSPACE_API_KEY,
          },
          administrator.session
        )
      );
      const { referenceId: sessionRefId } = ok(
        await core.call(
          'vault.secret-create',
          {
            workspaceId,
            secretKind: 'login-session',
            material: WORKSPACE_SESSION_V1,
          },
          administrator.session
        )
      );

      // Worker grants (gateway-only, exact destination) and person Action grants point to the same two stored secrets.
      const { grantId: workerApiKeyGrantId } = ok(
        await core.call(
          'vault.grant-create',
          {
            workspaceId,
            referenceId: apiKeyRefId,
            injectionPath: 'gateway-only',
            destination,
          },
          administrator.session
        )
      );
      const { grantId: workerSessionGrantId } = ok(
        await core.call(
          'vault.grant-create',
          {
            workspaceId,
            referenceId: sessionRefId,
            injectionPath: 'gateway-only',
            destination,
          },
          administrator.session
        )
      );
      const { grantId: personApiKeyGrantId } = ok(
        await core.call(
          'vault.grant-create',
          {
            workspaceId,
            referenceId: apiKeyRefId,
            actionMcpTarget: {
              serverId: WORKSPACE_SERVER,
              endpoint: wsUpstream.url,
              slot: 'api-key',
            },
          },
          administrator.session
        )
      );
      const { grantId: personSessionGrantId } = ok(
        await core.call(
          'vault.grant-create',
          {
            workspaceId,
            referenceId: sessionRefId,
            actionMcpTarget: {
              serverId: WORKSPACE_SERVER,
              endpoint: wsUpstream.url,
              slot: 'login-session',
            },
          },
          administrator.session
        )
      );

      ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId,
            mcpId: created.entry.id,
            expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
            bindingRevision: created.entry.bindingRevision,
            allowedTools: [READ_TOOL, WRITE_TOOL],
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
            credentialBindings: [
              {
                slot: 'api-key',
                vaultGrantId: workerApiKeyGrantId,
                sink: { kind: 'header', name: 'X-Api-Key' },
                presentation: 'raw',
              },
              {
                slot: 'login-session',
                vaultGrantId: workerSessionGrantId,
                sink: { kind: 'header', name: 'X-Login-Session' },
                presentation: 'raw',
              },
            ],
            personActions: {
              tools: [
                {
                  name: READ_TOOL,
                  effect: 'read',
                  definition: { name: READ_TOOL, inputSchema: MESSAGE_SCHEMA },
                },
              ],
              credentialBindings: [
                {
                  slot: 'api-key',
                  vaultGrantId: personApiKeyGrantId,
                  sink: { kind: 'header', name: 'X-Api-Key' },
                  presentation: 'raw',
                },
                {
                  slot: 'login-session',
                  vaultGrantId: personSessionGrantId,
                  sink: { kind: 'header', name: 'X-Login-Session' },
                  presentation: 'raw',
                },
              ],
            },
          },
          operator
        )
      );

      const searched = ok(
        await core.call('action.search', { workspaceId, query: '', limit: 100 }, member.session)
      ) as {
        items: Array<{
          key: { origin: string; serverId?: string; toolName?: string };
          version: string;
          bindingRevision: number;
        }>;
      };
      const personReadPin = searched.items.find(
        (item) =>
          item.key.origin === 'mcp' &&
          item.key.serverId === WORKSPACE_SERVER &&
          item.key.toolName === READ_TOOL
      );
      expect(personReadPin).toBeDefined();

      const schedule = await scheduleWork(
        core,
        workspaceId,
        member,
        new Date(Date.now() + 800).toISOString()
      );
      const task = await firstRun(core, workspaceId, member, schedule);
      const turn = await workerTurn(host, task);
      const headersBeforeWorkerFirst = wsUpstream.observedHeaders.length;
      const told = [await turn.tools(WORKSPACE_SERVER)];

      try {
        accepted(told[0]!);

        // Before rotation: Worker marked read runs unasked and brings both current values.
        const beforeWorkerMark = `ws-worker-before-${randomUUID()}`;
        const firstReply = await turn.tool(
          WORKSPACE_SERVER,
          READ_TOOL,
          { message: beforeWorkerMark },
          'ws-worker-before'
        );
        told.push(firstReply);
        toolResult(firstReply);
        expect(await requestsIn(core, task, member)).toEqual([]);
        expect(
          wsReceived.filter(
            ({ name, arguments: { message } }) => name === READ_TOOL && message === beforeWorkerMark
          )
        ).toEqual([{ name: READ_TOOL, arguments: { message: beforeWorkerMark } }]);

        const firstWorkerHeaders = wsUpstream.observedHeaders.slice(headersBeforeWorkerFirst);
        expect(firstWorkerHeaders.length).toBeGreaterThan(0);
        for (const headers of firstWorkerHeaders) {
          expect(headers.get('x-api-key')).toBe(WORKSPACE_API_KEY);
          expect(headers.get('x-login-session')).toBe(WORKSPACE_SESSION_V1);
        }

        // Before rotation: person read brings the same two current values.
        const beforePersonMark = `ws-person-before-${randomUUID()}`;
        const headersBeforePersonFirst = wsUpstream.observedHeaders.length;
        ok(
          await core.call(
            'action.read',
            {
              workspaceId,
              key: personReadPin!.key,
              version: personReadPin!.version,
              bindingRevision: personReadPin!.bindingRevision,
              arguments: { message: beforePersonMark },
            },
            member.session
          )
        );
        expect(
          wsReceived.filter(
            ({ name, arguments: { message } }) => name === READ_TOOL && message === beforePersonMark
          )
        ).toEqual([{ name: READ_TOOL, arguments: { message: beforePersonMark } }]);
        const firstPersonHeaders = wsUpstream.observedHeaders.slice(headersBeforePersonFirst);
        expect(firstPersonHeaders.length).toBeGreaterThan(0);
        for (const headers of firstPersonHeaders) {
          expect(headers.get('x-api-key')).toBe(WORKSPACE_API_KEY);
          expect(headers.get('x-login-session')).toBe(WORKSPACE_SESSION_V1);
        }

        // Rotate the session secret once: same reference, same four grants, same binding.
        ok(
          await core.call(
            'vault.secret-rotate',
            {
              workspaceId,
              referenceId: sessionRefId,
              material: WORKSPACE_SESSION_V2,
            },
            administrator.session
          )
        );

        // After rotation: next Worker read brings the unchanged API key and rotated session, never the old one.
        const afterWorkerMark = `ws-worker-after-${randomUUID()}`;
        const headersBeforeWorkerSecond = wsUpstream.observedHeaders.length;
        const secondReply = await turn.tool(
          WORKSPACE_SERVER,
          READ_TOOL,
          { message: afterWorkerMark },
          'ws-worker-after'
        );
        told.push(secondReply);
        toolResult(secondReply);
        expect(await requestsIn(core, task, member)).toEqual([]);
        expect(
          wsReceived.filter(
            ({ name, arguments: { message } }) => name === READ_TOOL && message === afterWorkerMark
          )
        ).toEqual([{ name: READ_TOOL, arguments: { message: afterWorkerMark } }]);

        const secondWorkerHeaders = wsUpstream.observedHeaders.slice(headersBeforeWorkerSecond);
        expect(secondWorkerHeaders.length).toBeGreaterThan(0);
        for (const headers of secondWorkerHeaders) {
          expect(headers.get('x-api-key')).toBe(WORKSPACE_API_KEY);
          expect(headers.get('x-login-session')).toBe(WORKSPACE_SESSION_V2);
          expect(headers.get('x-login-session')).not.toBe(WORKSPACE_SESSION_V1);
        }

        // After rotation: next person read brings the unchanged API key and rotated session, never the old one.
        const afterPersonMark = `ws-person-after-${randomUUID()}`;
        const headersBeforePersonSecond = wsUpstream.observedHeaders.length;
        ok(
          await core.call(
            'action.read',
            {
              workspaceId,
              key: personReadPin!.key,
              version: personReadPin!.version,
              bindingRevision: personReadPin!.bindingRevision,
              arguments: { message: afterPersonMark },
            },
            member.session
          )
        );
        expect(
          wsReceived.filter(
            ({ name, arguments: { message } }) => name === READ_TOOL && message === afterPersonMark
          )
        ).toEqual([{ name: READ_TOOL, arguments: { message: afterPersonMark } }]);
        const secondPersonHeaders = wsUpstream.observedHeaders.slice(headersBeforePersonSecond);
        expect(secondPersonHeaders.length).toBeGreaterThan(0);
        for (const headers of secondPersonHeaders) {
          expect(headers.get('x-api-key')).toBe(WORKSPACE_API_KEY);
          expect(headers.get('x-login-session')).toBe(WORKSPACE_SESSION_V2);
          expect(headers.get('x-login-session')).not.toBe(WORKSPACE_SESSION_V1);
        }

        // Unmarked tool on the same server asks instead of running unasked.
        const unmarkedMark = `ws-unmarked-${randomUUID()}`;
        const unmarkedReply = await turn.tool(
          WORKSPACE_SERVER,
          WRITE_TOOL,
          { message: unmarkedMark },
          'ws-unmarked'
        );
        told.push(unmarkedReply);
        accepted(unmarkedReply);
        expect(
          wsReceived.filter(
            ({ name, arguments: { message } }) => name === WRITE_TOOL && message === unmarkedMark
          )
        ).toEqual([]);
        const unmarkedRequests = await requestsIn(core, task, member);
        expect(unmarkedRequests).toHaveLength(1);
        ok(await decide(core, task, unmarkedRequests[0]!, member, 'denied'));
        expect(
          wsReceived.filter(
            ({ name, arguments: { message } }) => name === WRITE_TOOL && message === unmarkedMark
          )
        ).toEqual([]);
      } finally {
        const finished = await turn.finish();
        told.push(finished);
        accepted(finished);
        await endOfTask(core, host, task, member);
      }

      // The Worker never receives any credential value in its package, environment/commands, or replies.
      const handed = [
        ...host.given.map(({ bytes }) => bytes.toString('latin1')),
        JSON.stringify(host.commands),
        ...told.map(({ text }) => text),
      ].join('\n');
      expect(handed).toContain(turn.capabilityToken);
      for (const secret of [WORKSPACE_API_KEY, WORKSPACE_SESSION_V1, WORKSPACE_SESSION_V2]) {
        for (const form of ['utf8', 'base64', 'hex'] as const) {
          expect(
            handed.includes(Buffer.from(secret).toString(form).replace(/=+$/, '')),
            `Worker received Workspace MCP credential as ${form}`
          ).toBe(false);
        }
      }
    } finally {
      await wsUpstream.close().catch(() => undefined);
    }
  }, 180_000);
});
