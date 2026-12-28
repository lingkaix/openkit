// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  startCore,
  stopCores,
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
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { restrictTool } from '../test-support/worker-tools.js';
import {
  insertLegacyPreGh908PermissionDecisions,
  readStoredPendingRequestRow,
} from './test-support/direct-task-subject-fixtures.js';

/*
 * Retained storage compatibility for gh-908 (A-EVO-18, A-POL-104):
 * 1. Pre-gh-908 PermissionDecision rows (human principal with onBehalfOf: null, and legacy
 *    subject_summary_json) stay readable unchanged via permission.workspace-list.
 * 2. An open pre-gh-908 Worker Tool approval row can be granted after the update, runs once,
 *    and is judged again with the Agent as principal so a current Agent-scoped prohibition stops it.
 */

const SERVER = 'team-tool';
let provider: ModelProvider;
let upstream: McpHttpStub;
let seed: WorkerSeed;
const received: string[] = [];

beforeAll(async () => {
  upstream = await createMcpHttpStub({
    toolNames: ['echo'],
    onCall: (message) => {
      received.push(message);
    },
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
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
  const operator = await openOperator(core, administrator);
  await registerTool(core, operator, { kind: 'server' }, upstream.url);
  const { entry, revision, credentialBindings } = ok(
    await core.call('administration.server-mcp-read', { mcpId: SERVER }, operator)
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId: SERVER,
        expectedRevision: revision,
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
}, 300_000);

afterEach(async () => {
  received.length = 0;
  await stopCores();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
  await upstream?.close();
});

async function applyStatement(
  core: Core,
  administrator: Person,
  statement: Record<string, unknown>
) {
  const proposal = await proposePolicy(core, provider, administrator, (document) => ({
    ...document,
    statements: [
      ...document.statements.filter((existing: { id: string }) => existing.id !== statement.id),
      statement,
    ],
  }));
  ok(await core.call('administration.configuration-apply', proposal, administrator.session));
}

describe('pre-gh-908 retained PermissionDecisions and open approvals', () => {
  it('reads pre-gh-908 PermissionDecision rows unchanged via permission.workspace-list', async () => {
    const { workspaceId, owner } = seed.team;
    const { core } = await openWorkers(seed);
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Legacy decision thread', visibility: 'workspace' },
        owner.session
      )
    );
    const mediatedId = allocateEntityId('pd');
    const toolId = allocateEntityId('pd');
    const turnId = allocateEntityId('tu');
    insertLegacyPreGh908PermissionDecisions(core.dataRoot, workspaceId, {
      mediatedDecisionId: mediatedId,
      toolDecisionId: toolId,
      userId: owner.userId,
      agentId: WORKER_AGENT,
      threadId,
      turnId,
    });

    const { permissionDecisions } = ok(
      await core.call('permission.workspace-list', { workspaceId }, owner.session)
    );
    const mediated = permissionDecisions.find(
      (row: { decisionId: string }) => row.decisionId === mediatedId
    );
    expect(mediated).toMatchObject({
      decisionId: mediatedId,
      enforcementPoint: 'vault.binding-deliver@decide',
      subjectSummary: {
        principal: { kind: 'human', id: owner.userId },
        onBehalfOf: null,
        responsibleHumanId: owner.userId,
      },
      mediation: {
        subject: {
          principal: { kind: 'human', id: owner.userId },
          onBehalfOf: null,
          responsibleHumanId: owner.userId,
        },
      },
    });
    const legacyTool = permissionDecisions.find(
      (row: { decisionId: string }) => row.decisionId === toolId
    );
    expect(legacyTool).toMatchObject({
      decisionId: toolId,
      enforcementPoint: 'worker.tool-call',
      subjectSummary: { responsibleUserId: owner.userId, agentId: WORKER_AGENT },
    });
  }, 120_000);

  it('grants an open pre-gh-908 Worker Tool approval across restart once, and stops another when a current Agent prohibition exists', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const restrictedSeed = await restrictTool(seed, 'echo', 'require_approval', SERVER);
    const { core, host } = await openWorkers(restrictedSeed);
    const dataRoot = core.dataRoot;

    let releaseTurn = () => {};
    const turnDone = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await turnDone;
      accepted(await turn.finish());
    };

    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);

    // Raise two open Worker Tool approvals before restart.
    const ask1 = await turn.tool(SERVER, 'echo', { message: 'legacy-approved-1' }, 'req-1');
    accepted(ask1);
    const approval1 = JSON.parse(ask1.text).result.structuredContent.requestId as string;

    const ask2 = await turn.tool(SERVER, 'echo', { message: 'legacy-blocked-2' }, 'req-2');
    accepted(ask2);
    const approval2 = JSON.parse(ask2.text).result.structuredContent.requestId as string;

    releaseTurn();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    await core.stop();

    // Confirm both stored rows carry no proposalDigest (matching pre-gh-908 open approval rows).
    for (const requestId of [approval1, approval2]) {
      const stored = readStoredPendingRequestRow(dataRoot, workspaceId, requestId);
      expect(stored.state).toBe('pending');
      expect(stored.requesterKind).toBe('worker');
      expect(stored.serverId).toBe(SERVER);
      expect(stored.authorizationContextJson ?? '').not.toContain('proposalDigest');
    }

    // Restart Core and grant the first open approval: executes once and records Agent principal.
    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const grant1Id = randomUUID();
    ok(
      await restarted.call(
        'approval.respond',
        {
          workspaceId,
          threadId: task.threadId,
          turnId: task.turnId,
          approvalRequestId: approval1,
          requestId: grant1Id,
          decision: 'granted',
        },
        owner.session,
        grant1Id
      )
    );
    expect(received).toEqual(['legacy-approved-1']);
    // Replaying the same grant executes nothing a second time.
    ok(
      await restarted.call(
        'approval.respond',
        {
          workspaceId,
          threadId: task.threadId,
          turnId: task.turnId,
          approvalRequestId: approval1,
          requestId: grant1Id,
          decision: 'granted',
        },
        owner.session,
        grant1Id
      )
    );
    expect(received).toEqual(['legacy-approved-1']);

    const afterFirst = ok(
      await restarted.call('permission.workspace-list', { workspaceId }, owner.session)
    ).permissionDecisions;
    expect(
      afterFirst.find((row: { approvalId: string | null }) => row.approvalId === approval1)
    ).toMatchObject({
      result: 'allow',
      enforcementPoint: 'approval.respond',
      subjectSummary: {
        principal: { kind: 'agent', id: WORKER_AGENT },
        onBehalfOf: owner.userId,
        actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
        responsibleHumanId: owner.userId,
      },
    });

    // Add an Agent-scoped prohibition for WORKER_AGENT before granting the second open approval.
    await applyStatement(restarted, administrator, {
      id: 'prohibit-agent-after-open-approval',
      kind: 'permission',
      effect: 'prohibit',
      state: 'active',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'agent', id: WORKER_AGENT }],
        actions: ['tool.use'],
        resources: [{ kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' }],
      },
      lifetime: {
        anchor: {
          owner: { kind: 'workspace', workspaceId },
          kind: 'workspace',
          id: workspaceId,
        },
      },
    });

    const grant2Id = randomUUID();
    await restarted.call(
      'approval.respond',
      {
        workspaceId,
        threadId: task.threadId,
        turnId: task.turnId,
        approvalRequestId: approval2,
        requestId: grant2Id,
        decision: 'granted',
      },
      owner.session,
      grant2Id
    );
    // Upstream never received the second call.
    expect(received).toEqual(['legacy-approved-1']);
    const afterSecond = ok(
      await restarted.call('permission.workspace-list', { workspaceId }, owner.session)
    ).permissionDecisions;
    expect(
      afterSecond.find((row: { approvalId: string | null }) => row.approvalId === approval2)
    ).toMatchObject({
      result: 'deny',
      enforcementPoint: 'approval.respond',
      contextSummary: { refusalReason: 'tool_unavailable' },
      subjectSummary: {
        principal: { kind: 'agent', id: WORKER_AGENT },
        onBehalfOf: owner.userId,
        responsibleHumanId: owner.userId,
      },
    });
  }, 180_000);
});
