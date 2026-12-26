// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import {
  type CoordinatorView,
  dispatchFor,
  openGoal,
  planFirst,
  proposal,
  toolResource,
} from '../test-support/goal-work.js';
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
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { SECRET_FILE, type StoredSecret, storeSecret } from '../test-support/worker-secret.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * Contract of docs/core/policy.md Subject for Worker mediation (`gh-908`):
 * - Direct Tasks record principal = Worker Agent, onBehalfOf = initiating human, actor = Worker Agent.
 * - Goal Tasks record principal = Worker Agent, onBehalfOf = null, and evaluate Vault delivery inside
 *   the Goal envelope at first start and rotation.
 * - Agent-scoped rules restrict only that Agent; human-scoped rules restrict every Agent for that person.
 * - mcp_tool_unobserved warnings state for whom the condition holds.
 */

const SECOND_AGENT = 'agent_codex_second';
const SERVER = 'team-tool';
const SECRET = 'direct-task-subject-secret-7a1c';
const ROTATED = 'direct-task-subject-rotated-9b4e';
const PATIENCE = { timeout: 60_000, interval: 100 };

let provider: ModelProvider;
let upstream: McpHttpStub;
let seed: WorkerSeed;
let secret: StoredSecret;
const received: string[] = [];

async function wireAgents(
  dataRoot: string,
  workspaceId: string,
  grantId: string,
  withMcp: boolean
): Promise<void> {
  const primaryPath = join(dataRoot, 'config', 'agents', 'codex.agent.jsonc');
  const primary = JSON.parse(await readFile(primaryPath, 'utf8'));
  primary.sandbox.credentialDeclarations = [
    {
      id: 'github-token',
      requirementId: 'github-token',
      visibility: 'runtime-file',
      targetPath: SECRET_FILE,
      required: true,
      purpose: 'Access the Workspace fixture secret.',
    },
  ];
  if (withMcp) primary.mcp = [{ id: SERVER }];
  await writeFile(primaryPath, JSON.stringify(primary));

  const second = structuredClone(primary);
  second.id = SECOND_AGENT;
  second.displayName = 'Second Codex';
  await writeFile(
    join(dataRoot, 'config', 'agents', 'codex-second.agent.jsonc'),
    JSON.stringify(second)
  );

  const wsPath = join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
  const ws = JSON.parse(await readFile(wsPath, 'utf8'));
  ws.workspace.agents = [
    {
      agentId: WORKER_AGENT,
      credentialBindings: [{ requirementId: 'github-token', vaultGrantId: grantId }],
    },
    {
      agentId: SECOND_AGENT,
      credentialBindings: [{ requirementId: 'github-token', vaultGrantId: grantId }],
    },
  ];
  await writeFile(wsPath, JSON.stringify(ws));
}

async function registerTeamMcp(dataRoot: string, administrator: Person): Promise<void> {
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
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
}

async function callTeamEcho(turn: WorkerTurn, message: string, id = randomUUID()) {
  const reply = await turn.tool(SERVER, 'echo', { message }, id);
  expect(reply.status).toBe(200);
  return JSON.parse(reply.text).result as {
    isError?: boolean;
    content?: Array<{ text: string }>;
    structuredContent?: { code?: string; approvalRequestId?: string };
  };
}

async function applyPolicyStatement(
  core: Core,
  administrator: Person,
  statement: Record<string, unknown>
) {
  const candidate = await proposePolicy(core, provider, administrator, (document) => ({
    ...document,
    statements: [
      ...document.statements.filter((existing: { id: string }) => existing.id !== statement.id),
      statement,
    ],
  }));
  ok(await core.call('administration.configuration-apply', candidate, administrator.session));
  return candidate;
}

async function startTaskWithAgent(
  core: Core,
  workspaceId: string,
  person: Person,
  agentId: string
): Promise<WorkerTask> {
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: `Work for ${agentId}`, visibility: 'workspace' },
      person.session
    )
  );
  const { turn } = ok(
    await core.call(
      'task.start',
      { workspaceId, threadId, input: `Run as ${agentId}`, agentId },
      person.session
    )
  );
  return { workspaceId, threadId, turnId: turn.id };
}

beforeAll(async () => {
  upstream = await createMcpHttpStub({
    toolNames: ['echo'],
    onCall: (message) => {
      received.push(message);
    },
  });
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET, 'runtime-file');
  await registerTeamMcp(seed.team.dataRoot, seed.team.administrator);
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

describe('Worker direct-Task and Goal-Task decision subjects (gh-908)', () => {
  it('records Worker Agent principal on behalf of the human, scopes Agent vs human rules, and names subjects on unobserved MCP warnings', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed, (place) =>
      wireAgents(place, workspaceId, secret.grantId, true)
    );

    const started: WorkerTurn[] = [];
    let releaseFirst = () => {};
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      started.push(turn);
      await firstDone;
      accepted(await turn.finish());
    };

    const task1 = await startTaskWithAgent(core, workspaceId, owner, WORKER_AGENT);
    const turn1 = await workerTurn(host, task1);
    expect(turn1.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);
    const echoOk = await callTeamEcho(turn1, 'hello-agent-1');
    expect(echoOk.isError).not.toBe(true);
    releaseFirst();
    expect(await endOfTask(core, host, task1, owner)).toMatchObject({ status: 'completed' });

    const { permissionDecisions } = ok(
      await core.call('permission.workspace-list', { workspaceId }, owner.session)
    );
    const deliver = permissionDecisions.find(
      (row: { action: string; enforcementPoint: string }) =>
        row.enforcementPoint === 'vault.binding-deliver@decide'
    );
    expect(deliver).toMatchObject({
      result: 'allow',
      subjectSummary: {
        principal: { kind: 'agent', id: WORKER_AGENT },
        onBehalfOf: owner.userId,
        actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
        process: { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        credentialKind: 'worker-package',
        responsibleHumanId: owner.userId,
      },
      mediation: {
        subject: {
          principal: { kind: 'agent', id: WORKER_AGENT },
          onBehalfOf: owner.userId,
          actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
          process: { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
          credentialKind: 'worker-package',
          responsibleHumanId: owner.userId,
        },
      },
    });
    const toolDecision = permissionDecisions.find(
      (row: { enforcementPoint: string }) => row.enforcementPoint === 'worker.tool-call'
    );
    expect(toolDecision).toMatchObject({
      result: 'allow',
      action: 'tool.use',
      subjectSummary: {
        principal: { kind: 'agent', id: WORKER_AGENT },
        onBehalfOf: owner.userId,
        actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
        process: { workspaceId, threadId: task1.threadId, turnId: task1.turnId },
        credentialKind: 'worker-package',
        responsibleHumanId: owner.userId,
      },
    });

    // Prohibit only WORKER_AGENT on team-tool/echo, plus an unobserved Tool to verify warning text.
    const anchor = {
      owner: { kind: 'workspace', workspaceId },
      kind: 'workspace',
      id: workspaceId,
    };
    const agentCandidate = await applyPolicyStatement(core, administrator, {
      id: 'prohibit-primary-agent-echo',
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
        resources: [
          { kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' },
          { kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'future_erase' },
        ],
      },
      lifetime: { anchor },
    });
    const { items: adminWorkspaces } = ok(
      await core.call('workspace.list', {}, administrator.session)
    ) as { items: Array<{ workspace: { id: string }; ownerUserId: string }> };
    const personalWs = adminWorkspaces.find((item) => item.ownerUserId === administrator.userId)!
      .workspace.id;
    const candidateRef = agentCandidate.candidate as { artifactId: string };
    const candidateArtifact = ok(
      await core.call(
        'artifact.read',
        { workspaceId: personalWs, artifactId: candidateRef.artifactId },
        administrator.session
      )
    );
    const preview = JSON.parse((candidateArtifact.content as { body: string }).body) as {
      warnings?: Array<{ code: string; message: string }>;
    };
    expect(preview.warnings).toContainEqual(
      expect.objectContaining({
        code: 'mcp_tool_unobserved',
        message: expect.stringContaining(`Agent ${WORKER_AGENT}`),
      })
    );

    // Primary Agent is refused; second Agent of the same person still succeeds.
    let releasePrimary = () => {};
    const primaryDone = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await primaryDone;
      accepted(await turn.finish());
    };
    const primaryTask = await startTaskWithAgent(core, workspaceId, owner, WORKER_AGENT);
    const primaryTurn = await workerTurn(host, primaryTask);
    expect(await callTeamEcho(primaryTurn, 'blocked-primary')).toMatchObject({
      isError: true,
      structuredContent: { code: 'tool_unavailable' },
    });
    releasePrimary();
    expect(await endOfTask(core, host, primaryTask, owner)).toMatchObject({ status: 'completed' });

    let releaseSecond = () => {};
    const secondDone = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await secondDone;
      accepted(await turn.finish());
    };
    const secondTask = await startTaskWithAgent(core, workspaceId, owner, SECOND_AGENT);
    const secondTurn = await workerTurn(host, secondTask);
    expect(await callTeamEcho(secondTurn, 'allowed-second')).toMatchObject({
      content: [{ text: 'allowed-second' }],
    });

    // Adding a human-scoped prohibition restricts the second Agent too, and qualifies the warning by User.
    const humanCandidate = await applyPolicyStatement(core, administrator, {
      id: 'prohibit-owner-echo',
      kind: 'permission',
      effect: 'prohibit',
      state: 'active',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human', id: owner.userId }],
        actions: ['tool.use'],
        resources: [
          { kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'echo' },
          { kind: 'mcp-tool', workspaceId, serverId: SERVER, toolName: 'future_erase' },
        ],
      },
      lifetime: { anchor },
    });
    const humanCandidateRef = humanCandidate.candidate as { artifactId: string };
    const humanPreview = JSON.parse(
      (
        ok(
          await core.call(
            'artifact.read',
            { workspaceId: personalWs, artifactId: humanCandidateRef.artifactId },
            administrator.session
          )
        ).content as { body: string }
      ).body
    ) as { warnings?: Array<{ code: string; message: string }> };
    expect(humanPreview.warnings).toContainEqual(
      expect.objectContaining({
        code: 'mcp_tool_unobserved',
        message: expect.stringContaining(`User ${owner.userId} (and work acting for them)`),
      })
    );
    expect(await callTeamEcho(secondTurn, 'blocked-by-human-rule')).toMatchObject({
      isError: true,
      structuredContent: { code: 'tool_unavailable' },
    });
    releaseSecond();
    expect(await endOfTask(core, host, secondTask, owner)).toMatchObject({ status: 'completed' });
    expect(received).toEqual(['hello-agent-1', 'allowed-second']);
  }, 180_000);

  it('delivers and rotates a secret inside the Goal envelope, and denies a Goal Task without the vault.use right', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const workspaceContainer = {
      kind: 'container' as const,
      container: {
        kind: 'workspace' as const,
        id: workspaceId,
        owner: { kind: 'workspace' as const, workspaceId },
      },
    };

    // (A) Goal Plan WITH vault.use and Workspace container: first start AND rotation succeed.
    const rootWithVault = await copyRoot(seed.team.dataRoot);
    await wireAgents(rootWithVault, workspaceId, secret.grantId, false);
    const seedWithVault: WorkerSeed = {
      ...seed,
      team: { ...seed.team, dataRoot: rootWithVault },
    };
    const goalWithVault = await openGoal(seedWithVault, provider, (view: CoordinatorView) => {
      if (view.record.goal.activePlanVersionId === null) {
        if (view.record.cards.length === 0) {
          if (view.results.length === 0)
            return {
              toolCalls: [
                {
                  name: 'goal_card_create',
                  arguments: { description: 'Deliver secret inside Goal', priority: 1 },
                },
              ],
            };
          if (view.results.length === 1) {
            const proposed = proposal(view.results[0]);
            proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
            proposed.goalDomain.scope.resources = [
              ...proposed.goalDomain.scope.resources,
              workspaceContainer,
            ];
            return { toolCalls: [{ name: 'goal_plan_propose', arguments: proposed }] };
          }
          return { text: 'Proposed.' };
        }
        return { text: 'Waiting.' };
      }
      return view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Use the secret and submit.', {}, [
            toolResource(workspaceId),
            workspaceContainer,
          ])
        : { text: 'Given.' };
    });

    await goalWithVault.decide('goal.plan.approve');
    const worker = await goalWithVault.worker();
    expect(worker.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);

    // Goal Task Tool limits remain bounded by the Plan.
    expect(
      await useTool(worker, 'work_input_request', { requestId: 'ask', questions: [] })
    ).toMatchObject({ code: 'tool_unavailable' });
    goalWithVault.host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from('Goal secret report.') : turn.transcript(path);
    expect(await useTool(worker, SUBMIT, reportOf(worker))).not.toHaveProperty('code');

    // Rotation while the Goal Worker runs succeeds inside the Goal envelope.
    const core = goalWithVault.core();
    ok(
      await core.call(
        'vault.secret-rotate',
        { workspaceId, referenceId: secret.referenceId, material: ROTATED },
        administrator.session
      )
    );
    const [{ planId }] = ok(
      await core.call('vault.injection-plan-list', { workspaceId }, administrator.session)
    ).items;
    const [{ receiptId }] = ok(
      await core.call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items;
    const replaceRequestId = randomUUID();
    ok(
      await core.call(
        'vault.binding-replace',
        {
          workspaceId,
          bindingThreadId: worker.lineage.threadId,
          planId,
          expectedReceiptId: receiptId,
          materialVersion: 2,
          requestId: replaceRequestId,
        },
        administrator.session,
        replaceRequestId
      )
    );
    expect(worker.place.secretFiles.get(SECRET_FILE)).toBe(ROTATED);
    worker.say('Done with rotated secret.');
    accepted(await worker.finish());

    const deliveries = ok(
      await core.call('permission.workspace-list', { workspaceId }, owner.session)
    ).permissionDecisions.filter(
      (row: { enforcementPoint: string }) => row.enforcementPoint === 'vault.binding-deliver@decide'
    );
    expect(deliveries).toHaveLength(2);
    for (const delivery of deliveries) {
      expect(delivery).toMatchObject({
        result: 'allow',
        mediation: {
          subject: {
            principal: { kind: 'agent', id: WORKER_AGENT },
            onBehalfOf: null,
            actor: { kind: 'agent', id: WORKER_AGENT, responsibleUserId: owner.userId },
            responsibleHumanId: owner.userId,
          },
        },
      });
    }
    await stopCores();

    // (B) Goal Plan WITHOUT vault.use: Coordinator dispatch is refused before any Task starts.
    const rootWithoutVault = await copyRoot(seed.team.dataRoot);
    await wireAgents(rootWithoutVault, workspaceId, secret.grantId, false);
    const seedWithoutVault: WorkerSeed = {
      ...seed,
      team: { ...seed.team, dataRoot: rootWithoutVault },
    };
    const dispatchRefusals: unknown[] = [];
    const goalWithoutVault = await openGoal(seedWithoutVault, provider, (view: CoordinatorView) => {
      const planning = planFirst(view);
      if (planning) return planning;
      if (view.results.length > 0) {
        dispatchRefusals.push(...view.results);
        return { text: 'Refused at dispatch.' };
      }
      return dispatchFor(view.record, 'Try without vault.use.');
    });
    await goalWithoutVault.decide('goal.plan.approve');
    await expect
      .poll(
        async () => (await goalWithoutVault.items(goalWithoutVault.address.threadId)).at(-1)?.text,
        PATIENCE
      )
      .toBe('Refused at dispatch.');
    expect(dispatchRefusals).toEqual([
      {
        code: 'goal_task_not_allowed',
        message:
          'The chosen Agent needs the right vault.use on this Workspace, and the approved Plan does not grant it. Propose a new Plan that grants vault.use on this Workspace container, and wait for approval.',
      },
    ]);
    expect((await goalWithoutVault.read()).tasks).toEqual([]);
    expect(goalWithoutVault.host.turns).toEqual([]);
    const receipts = ok(
      await goalWithoutVault
        .core()
        .call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items;
    expect(receipts).toEqual([]);
  }, 240_000);
});
