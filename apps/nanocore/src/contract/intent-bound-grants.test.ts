// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { arrangeToolRestriction } from '../test-support/conversation-policy.js';
import {
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import {
  type CoordinatorView,
  confirmCascade,
  dispatchFor,
  openGoal,
  patient,
  proposal,
  toolResource,
  whenIdle,
} from '../test-support/goal-work.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { SECRET_FILE, type StoredSecret, storeSecret } from '../test-support/worker-secret.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';

/*
 * Contract of docs/core/policy.md (`A-POL-91`–`A-POL-95`, `A-POL-104`, `A-POL-107`, `A-POL-118`)
 * and docs/core/work-model.md for Goal Task intent-bound grants (`gh-698`):
 * - Revised Goal intent preserves running Workers, steering, continuations, and granted approvals.
 * - Wider approved Plans preserve running work; narrower Plans and expired Plans stop effects,
 *   steering, continuations, post-approval Tool runs across Core restart, and queued continuations.
 * - Non-responsible Workspace members and administrators are refused before any Turn exists while
 *   still able to read and start a Task of their own; cancelled Cards and ended Tasks reuse
 *   `409 card_cancelled` and `409 task_ended`.
 * - Agent setup requirements (`vault.use`, `network.egress`) are exposed only on the Coordinator's
 *   internal `agent_list` tool and enforced at `goal.task.dispatch` and Sandbox supply.
 */

const SECOND_AGENT = 'agent_codex_second';
const SERVER = 'team-tool';
const SECRET = 'intent-bound-secret-v1-a83d';
const ROTATED = 'intent-bound-secret-v2-f92c';
const NOTES_NETWORK = {
  id: 'notes-service',
  host: 'notes.example.com',
  port: 443,
  protocol: 'rest',
  rules: [{ method: 'GET', path: '/pages/**' }],
  purpose: 'Read team notes.',
  binaries: ['/usr/local/bin/node'],
} as const;

let provider: ModelProvider;
let upstream: McpHttpStub;
let seed: WorkerSeed;
let secret: StoredSecret;
const received: string[] = [];

const workspaceResource = (workspaceId: string) => ({
  kind: 'container' as const,
  container: {
    kind: 'workspace' as const,
    id: workspaceId,
    owner: { kind: 'workspace' as const, workspaceId },
  },
});

async function configureAgents(
  dataRoot: string,
  workspaceId: string,
  options: {
    readonly withSecret?: boolean;
    readonly withNetwork?: boolean;
    readonly withMcp?: boolean;
  }
): Promise<void> {
  const primaryPath = join(dataRoot, 'config', 'agents', 'codex.agent.jsonc');
  const primary = JSON.parse(await readFile(primaryPath, 'utf8'));
  primary.sandbox.credentialDeclarations = options.withSecret
    ? [
        {
          id: 'github-token',
          requirementId: 'github-token',
          visibility: 'runtime-file',
          targetPath: SECRET_FILE,
          required: true,
          purpose: 'Access the Workspace fixture secret.',
        },
      ]
    : [];
  primary.sandbox.network = options.withNetwork ? [NOTES_NETWORK] : [];
  primary.mcp = options.withMcp ? [{ id: SERVER }] : [];
  await writeFile(primaryPath, JSON.stringify(primary));

  const second = structuredClone(primary);
  second.id = SECOND_AGENT;
  second.displayName = 'Second Codex';
  second.sandbox.credentialDeclarations = [];
  second.sandbox.network = [];
  await writeFile(
    join(dataRoot, 'config', 'agents', 'codex-second.agent.jsonc'),
    JSON.stringify(second)
  );

  const wsPath = join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
  const ws = JSON.parse(await readFile(wsPath, 'utf8'));
  ws.workspace.agents = [
    {
      agentId: WORKER_AGENT,
      ...(options.withSecret
        ? { credentialBindings: [{ requirementId: 'github-token', vaultGrantId: secret.grantId }] }
        : {}),
    },
    { agentId: SECOND_AGENT },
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
    structuredContent?: Record<string, unknown>;
  };
}

async function askQuestion(turn: WorkerTurn, requestId: string) {
  return useTool(turn, 'work_input_request', {
    requestId,
    prompt: 'May I continue?',
    questions: [
      {
        id: 'confirm',
        header: 'Continue',
        question: 'May I continue?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ],
  });
}

async function proposeAndApprovePlan(
  goal: Awaited<ReturnType<typeof openGoal>>,
  mutate: (proposed: ReturnType<typeof proposal>) => void
): Promise<void> {
  const reply = await whenIdle(async () => {
    const proposed = proposal(await goal.read());
    mutate(proposed);
    return goal.call('goal.plan.propose', { ...goal.address, ...proposed });
  });
  ok(reply);
  await goal.decide('goal.plan.approve');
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

describe('Goal Task intent-bound grants (gh-698)', () => {
  it('keeps running work across revised intent and wider Plans, and stops effects, steering, continuations, and post-restart approvals when narrowed or expired', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, { withSecret: true, withMcp: true });
    await arrangeToolRestriction(root, administrator.userId, {
      workspaceId,
      userId: owner.userId,
      serverId: SERVER,
      toolName: 'echo',
      effect: 'require_approval',
    });
    const localSeed: WorkerSeed = { ...seed, team: { ...seed.team, dataRoot: root } };
    const wsRes = workspaceResource(workspaceId);
    const echoRes = toolResource(workspaceId, 'echo', SERVER);
    const questionRes = toolResource(workspaceId, 'work_input_request');
    const submitRes = toolResource(workspaceId, SUBMIT);

    const goal = await openGoal(localSeed, provider, (view: CoordinatorView) => {
      if (view.record.goal.activePlanVersionId === null) {
        if (view.record.cards.length === 0) {
          if (view.results.length === 0)
            return {
              toolCalls: [
                { name: 'goal_card_create', arguments: { description: 'Work', priority: 1 } },
              ],
            };
          if (view.results.length === 1) {
            const proposed = proposal(view.results[0]);
            proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
            proposed.goalDomain.scope.resources = [
              ...proposed.goalDomain.scope.resources,
              echoRes,
              questionRes,
              wsRes,
            ];
            return { toolCalls: [{ name: 'goal_plan_propose', arguments: proposed }] };
          }
          return { text: 'Proposed.' };
        }
        return { text: 'Waiting.' };
      }
      return view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Work inside the approved Plan.', {}, [
            submitRes,
            echoRes,
            questionRes,
            wsRes,
          ])
        : { text: 'Given.' };
    });

    await goal.decide('goal.plan.approve');
    const worker1 = await goal.worker();
    const { threadId, turnId } = worker1.lineage;
    expect(worker1.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);

    // 1. Trigger a pending approval on `echo` before revising intent.
    const approvalBeforeRevise = await callTeamEcho(worker1, 'approved-after-revise');
    const pending1 = approvalBeforeRevise.structuredContent?.requestId as string;
    expect(typeof pending1).toBe('string');

    // Revise Goal intent: running Worker, steering, secret replacement, and pending approval stay allowed.
    const beforeRevise = await goal.read();
    ok(
      await whenIdle(() =>
        goal.call('goal.intent.revise', {
          ...goal.address,
          intent: 'Write one clearer file for the team',
          expectedRevision: beforeRevise.goal.intentRevision,
        })
      )
    );
    ok(
      await goal.call('task.steer', {
        threadId,
        turnId,
        input: 'Follow the clarified intent.',
      })
    );
    expect(goal.host.commands.filter(({ operation }) => operation === 'turn.steer')).toHaveLength(
      1
    );
    ok(
      await goal
        .core()
        .call(
          'vault.secret-rotate',
          { workspaceId, referenceId: secret.referenceId, material: ROTATED },
          administrator.session
        )
    );
    const [{ planId }] = ok(
      await goal.core().call('vault.injection-plan-list', { workspaceId }, administrator.session)
    ).items;
    const [{ receiptId }] = ok(
      await goal.core().call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items;
    const replaceRequestId = randomUUID();
    ok(
      await goal.core().call(
        'vault.binding-replace',
        {
          workspaceId,
          bindingThreadId: threadId,
          planId,
          expectedReceiptId: receiptId,
          materialVersion: 2,
          requestId: replaceRequestId,
        },
        administrator.session,
        replaceRequestId
      )
    );
    expect(worker1.place.secretFiles.get(SECRET_FILE)).toBe(ROTATED);
    const granted1 = ok(
      await goal.call('approval.respond', {
        threadId,
        turnId,
        approvalRequestId: pending1,
        decision: 'granted',
      })
    );
    expect(granted1.status).toBe('granted');
    expect(received).toEqual(['approved-after-revise']);

    // 2. Approve a WIDER Plan v2 (adds SECOND_AGENT): running Worker, steering, and continuation stay allowed.
    await proposeAndApprovePlan(goal, (proposed) => {
      proposed.goalDomain.scope.subjects = [
        { kind: 'agent', id: WORKER_AGENT },
        { kind: 'agent', id: SECOND_AGENT },
      ];
      proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
      proposed.goalDomain.scope.resources = [
        ...proposed.goalDomain.scope.resources,
        echoRes,
        questionRes,
        wsRes,
      ];
    });
    ok(
      await goal.call('task.steer', {
        threadId,
        turnId,
        input: 'Keep working under the wider Plan.',
      })
    );
    expect(goal.host.commands.filter(({ operation }) => operation === 'turn.steer')).toHaveLength(
      2
    );

    // Ask a question and finish Turn 1 -> answering starts an outcome continuation Turn under the wider Plan.
    const q1 = await askQuestion(worker1, randomUUID());
    const q1Id = q1.requestId as string;
    expect(typeof q1Id).toBe('string');
    worker1.say('Waiting for confirmation.');
    accepted(await worker1.finish());
    ok(
      await goal.call('question.answer', {
        threadId,
        userInputRequestId: q1Id,
        answers: { confirm: ['yes'] },
      })
    );
    const worker2 = await goal.worker([worker1]);
    expect(worker2.lineage.threadId).toBe(threadId);

    // 3. Trigger a pending `echo` approval on Turn 2, then approve a NARROWER Plan v3 removing `echo`.
    const approvalBeforeNarrow = await callTeamEcho(worker2, 'blocked-after-narrow');
    const pending2 = approvalBeforeNarrow.structuredContent?.requestId as string;
    expect(typeof pending2).toBe('string');

    await proposeAndApprovePlan(goal, (proposed) => {
      proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
      proposed.goalDomain.scope.resources = [
        ...proposed.goalDomain.scope.resources,
        questionRes,
        wsRes,
      ];
    });

    // Live `tools/list` hides `echo`, live `tools/call` refuses it, and steering refuses with `409 steer_target_stale`.
    const listedAfterNarrow = JSON.parse((await worker2.tools(SERVER)).text).result.tools;
    expect(listedAfterNarrow).toEqual([]);
    const narrowCall = await callTeamEcho(worker2, 'live-blocked');
    expect(narrowCall.isError).toBe(true);
    expect(narrowCall.structuredContent).toMatchObject({ code: 'tool_unavailable' });

    const steerAfterNarrow = await goal.call('task.steer', {
      threadId,
      turnId: worker2.lineage.turnId,
      input: 'Should not steer after narrowing.',
    });
    expect(steerAfterNarrow).toMatchObject({ status: 409, body: { code: 'steer_target_stale' } });
    expect(goal.host.commands.filter(({ operation }) => operation === 'turn.steer')).toHaveLength(
      2
    );

    // Ask a second question while Turn 2 ends so we can test outcome continuation refusal after narrowing.
    const q2 = await askQuestion(worker2, randomUUID());
    const q2Id = q2.requestId as string;
    expect(typeof q2Id).toBe('string');
    worker2.say('Turn 2 done.');
    accepted(await worker2.finish());
    await expect
      .poll(async () => (await goal.turn(threadId, worker2.lineage.turnId)).completedAt, patient)
      .not.toBeNull();

    // Restart Core, then grant the pre-narrowing pending approval -> MUST NOT execute upstream!
    await goal.crash();
    await goal.restart();
    const grantedAfterNarrow = await goal.call('approval.respond', {
      threadId,
      turnId: worker2.lineage.turnId,
      approvalRequestId: pending2,
      decision: 'granted',
    });
    expect([200, 409]).toContain(grantedAfterNarrow.status);
    expect(received).toEqual(['approved-after-revise']);
    const decisionsAfterNarrow = ok(await goal.call('permission.workspace-list', {}))
      .permissionDecisions as Array<{
      action: string;
      result: string;
      approvalId?: string | null;
      enforcementPoint?: string;
    }>;
    expect(
      decisionsAfterNarrow.some(
        (row) =>
          row.approvalId === pending2 &&
          row.action === 'tool.use' &&
          row.result === 'deny' &&
          row.enforcementPoint === 'approval.respond'
      )
    ).toBe(true);

    // Answering the waiting question under the narrowed Plan must NOT launch a continuation Sandbox.
    const turnsBeforeAnswer = goal.host.turns.length;
    ok(
      await goal.call('question.answer', {
        threadId,
        userInputRequestId: q2Id,
        answers: { confirm: ['yes'] },
      })
    );
    await setTimeout(500);
    expect(goal.host.turns.length).toBe(turnsBeforeAnswer);

    // Human `task.start` continuation under the narrowed Plan is refused before any Turn is created.
    const itemsBeforeRefusedStart = await goal.items(threadId);
    expect(
      await goal.call('task.start', { threadId, input: 'Continue after narrowing.' })
    ).toMatchObject({ status: 403, body: { code: 'goal_task_not_allowed' } });
    expect(await goal.items(threadId)).toHaveLength(itemsBeforeRefusedStart.length);

    // 4. Re-widen Plan v4 with a short `notAfter`, queue a human continuation while Host is offline,
    // wait for `notAfter` to expire across Core restart, and verify the queued continuation refuses to launch.
    const expiresAt = new Date(Date.now() + 2_500).toISOString();
    await proposeAndApprovePlan(goal, (proposed) => {
      proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
      proposed.goalDomain.scope.resources = [
        ...proposed.goalDomain.scope.resources,
        echoRes,
        questionRes,
        wsRes,
      ];
      proposed.goalDomain.lifetime = { ...proposed.goalDomain.lifetime, notAfter: expiresAt };
    });
    await goal.host.disconnect();
    const queued = ok(
      await goal.call('task.start', {
        threadId,
        agentId: WORKER_AGENT,
        input: 'Queued before Plan expiry.',
      })
    );
    const queuedTurnId = queued.turn.id as string;
    await setTimeout(3_000);
    await goal.crash();
    await goal.restart();
    await goal.host.connect();
    await expect
      .poll(async () => (await goal.turn(threadId, queuedTurnId)).status, patient)
      .toBe('failed');
    expect(await goal.turn(threadId, queuedTurnId)).toMatchObject({
      status: 'failed',
      error: {
        code: 'goal_task_not_allowed',
        message: 'The time of the approved Plan is over. A new Plan can give this work again.',
      },
    });
    expect(goal.host.turns.length).toBe(turnsBeforeAnswer);
    expect(
      await goal.call('task.start', { threadId, input: 'Continue after expiry.' })
    ).toMatchObject({
      status: 403,
      body: {
        code: 'goal_task_not_allowed',
        message: 'The time of the approved Plan is over. A new Plan can give this work again.',
      },
    });
  }, 300_000);

  it('refuses non-responsible continuations before a Turn exists and reuses 409 card_cancelled on cancelled Cards', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, { withSecret: true, withMcp: false });
    const localSeed: WorkerSeed = { ...seed, team: { ...seed.team, dataRoot: root } };
    const wsRes = workspaceResource(workspaceId);
    const submitRes = toolResource(workspaceId, SUBMIT);

    const goal = await openGoal(localSeed, provider, (view: CoordinatorView) => {
      if (view.record.goal.activePlanVersionId === null) {
        if (view.record.cards.length === 0) {
          if (view.results.length === 0)
            return {
              toolCalls: [
                { name: 'goal_card_create', arguments: { description: 'Work', priority: 1 } },
              ],
            };
          if (view.results.length === 1) {
            const proposed = proposal(view.results[0]);
            proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
            proposed.goalDomain.scope.resources = [...proposed.goalDomain.scope.resources, wsRes];
            return { toolCalls: [{ name: 'goal_plan_propose', arguments: proposed }] };
          }
          return { text: 'Proposed.' };
        }
        return { text: 'Waiting.' };
      }
      return view.record.tasks.length + view.results.length === 0
        ? dispatchFor(view.record, 'Work on the Card.', {}, [submitRes, wsRes])
        : { text: 'Given.' };
    });

    await goal.decide('goal.plan.approve');
    const worker1 = await goal.worker();
    const { threadId } = worker1.lineage;

    const expectedNonResponsible = {
      status: 403,
      body: {
        code: 'goal_task_not_allowed',
        message:
          'Only the person responsible for this Goal can continue its Task. You can start a Task of your own.',
      },
    };

    // Non-responsible Workspace member and non-responsible administrator cannot steer a running
    // Goal Task: refused 403 in the open transaction with no command sent to the Host and no Item.
    await joinWorkspace(goal.core(), workspaceId, owner, administrator);
    const itemsBeforeRefusedSteer = await goal.items(threadId);
    for (const caller of [member, administrator]) {
      expect(
        await goal.as(caller)('task.steer', {
          threadId,
          turnId: worker1.lineage.turnId,
          input: 'Steer another person Goal Task.',
        })
      ).toMatchObject(expectedNonResponsible);
    }
    expect(goal.host.commands.filter(({ operation }) => operation === 'turn.steer')).toHaveLength(
      0
    );
    expect(await goal.items(threadId)).toHaveLength(itemsBeforeRefusedSteer.length);

    // Responsible person can still steer the running Goal Task cleanly.
    ok(
      await goal.call('task.steer', {
        threadId,
        turnId: worker1.lineage.turnId,
        input: 'Responsible person steer.',
      })
    );
    expect(goal.host.commands.filter(({ operation }) => operation === 'turn.steer')).toHaveLength(
      1
    );

    worker1.say('Turn 1 finished.');
    accepted(await worker1.finish());
    await expect
      .poll(async () => (await goal.turn(threadId, worker1.lineage.turnId)).completedAt, patient)
      .not.toBeNull();

    const { targets } = ok(await goal.as(member)('conversation.targets', { threadId }));
    const workerTarget = targets.find((candidate: { targetRef: string }) =>
      candidate.targetRef.startsWith('running-worker:')
    )?.targetRef as string;
    expect(typeof workerTarget).toBe('string');

    // Non-responsible Workspace member and non-responsible administrator are refused before a Turn exists.
    const turnsBefore = (await goal.read()).tasks[0].turns.length;
    for (const caller of [member, administrator]) {
      expect(
        await goal.as(caller)('task.start', { threadId, input: 'Take over this Task.' })
      ).toMatchObject(expectedNonResponsible);
      expect(
        await goal.as(caller)('conversation.submit', {
          threadId,
          targetRef: workerTarget,
          input: 'Submit into another person Goal Task.',
        })
      ).toMatchObject(expectedNonResponsible);
    }
    expect((await goal.read()).tasks[0].turns).toHaveLength(turnsBefore);

    // Reading stays allowed for other Workspace members, and starting a Task of their own still works.
    expect(ok(await goal.as(member)('goal.read', goal.address)).goal.goalId).toBe(
      goal.address.goalId
    );
    expect(ok(await goal.as(member)('thread.read', { threadId })).id).toBe(threadId);
    const ownThreadId = ok(
      await goal.as(member)('thread.create', { name: 'Member own Task', visibility: 'workspace' })
    ).id as string;
    const ownTask = ok(
      await goal.as(member)('task.start', {
        threadId: ownThreadId,
        agentId: SECOND_AGENT,
        input: 'Start my own Task.',
      })
    );
    expect(ownTask.turn.id).toBeTruthy();
    const ownTurn = await workerTurn(goal.host, {
      workspaceId,
      threadId: ownThreadId,
      turnId: ownTask.turn.id as string,
    });
    accepted(await ownTurn.finish());

    // Responsible person naming an Agent outside the Plan is refused before any Turn is created.
    expect(
      await goal.call('task.start', {
        threadId,
        agentId: SECOND_AGENT,
        input: 'Run an unapproved Agent.',
      })
    ).toMatchObject({ status: 403, body: { code: 'goal_task_not_allowed' } });
    expect((await goal.read()).tasks[0].turns).toHaveLength(turnsBefore);

    // Responsible person CAN continue with the Plan-approved Agent.
    ok(await goal.call('task.start', { threadId, agentId: WORKER_AGENT, input: 'Continue.' }));
    const worker2 = await goal.worker([worker1]);
    expect(worker2.lineage.threadId).toBe(threadId);

    // Cancel the Card while Turn 2 is running: live Tool, secret replacement, steering, and continuations refuse.
    const { cards } = await goal.read();
    const [card] = cards;
    ok(
      await confirmCascade({
        call: (name, input) => whenIdle(() => goal.call(name, input)),
        operation: 'goal.card.cancel',
        address: { ...goal.address, cardId: card.cardId },
        input: { expectedRevision: card.revision, reason: 'Card no longer needed.' },
        unchanged: async () => {
          const selected = (await goal.read()).cards.find(
            (candidate: Record<string, unknown>) => candidate.cardId === card.cardId
          );
          expect(selected).toMatchObject({ cancelled: false });
          expect(selected?.stopping ?? null).toBeNull();
        },
      })
    );
    goal.host.exported = (path, turn) =>
      path.endsWith('report.md') ? Buffer.from('Blocked.') : turn.transcript(path);
    expect(await useTool(worker2, SUBMIT, reportOf(worker2))).toMatchObject({
      code: 'tool_unavailable',
    });
    expect(
      await goal.call('task.steer', {
        threadId,
        turnId: worker2.lineage.turnId,
        input: 'Steer after Card cancel.',
      })
    ).toMatchObject({ status: 409, body: { code: 'steer_target_stale' } });
    ok(
      await goal
        .core()
        .call(
          'vault.secret-rotate',
          { workspaceId, referenceId: secret.referenceId, material: 'rotated-after-card-cancel' },
          administrator.session
        )
    );
    const plans = ok(
      await goal.core().call('vault.injection-plan-list', { workspaceId }, administrator.session)
    ).items;
    const latestPlan = plans.find(
      (entry: { packageSnapshotId: string }) =>
        entry.packageSnapshotId === worker2.lineage.packageSnapshotId
    );
    const receipts = ok(
      await goal.core().call('vault.injection-receipt-list', { workspaceId }, administrator.session)
    ).items;
    const latestReceipt = receipts.find(
      (entry: { planId: string }) => entry.planId === latestPlan.planId
    );
    const cancelReplaceId = randomUUID();
    const replaceAfterCancel = await goal.core().call(
      'vault.binding-replace',
      {
        workspaceId,
        bindingThreadId: threadId,
        planId: latestPlan.planId,
        expectedReceiptId: latestReceipt.receiptId,
        materialVersion: 2,
        requestId: cancelReplaceId,
      },
      administrator.session,
      cancelReplaceId
    );
    expect(replaceAfterCancel.status).toBeGreaterThanOrEqual(400);

    // Wait for Turn 2 to finish, then confirm `task.start` and `conversation.submit` return `409 card_cancelled`.
    accepted(await worker2.finish());
    await expect
      .poll(async () => (await goal.turn(threadId, worker2.lineage.turnId)).completedAt, patient)
      .not.toBeNull();
    const expectedCardCancelled = {
      status: 409,
      body: {
        code: 'card_cancelled',
        message: 'The Goal card is stopping or cancelled.',
      },
    };
    expect(
      await goal.call('task.start', { threadId, agentId: WORKER_AGENT, input: 'After cancel.' })
    ).toMatchObject(expectedCardCancelled);
    expect(
      await goal.call('conversation.submit', {
        threadId,
        targetRef: workerTarget,
        input: 'After cancel via conversation.',
      })
    ).toMatchObject(expectedCardCancelled);
  }, 240_000);

  it('exposes requiredPlanRights and optionalPlanRights only on Coordinator agent_list, enforces vault.use at dispatch, and gates Sandbox network by Plan network.egress', async () => {
    const { workspaceId, owner } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, {
      withSecret: true,
      withNetwork: true,
      withMcp: false,
    });
    const localSeed: WorkerSeed = { ...seed, team: { ...seed.team, dataRoot: root } };
    const wsRes = workspaceResource(workspaceId);
    const submitRes = toolResource(workspaceId, SUBMIT);

    let coordinatorAgentList: unknown = null;
    const dispatchErrors: unknown[] = [];
    let phase:
      | 'list-and-plan'
      | 'dispatch-missing-vault'
      | 'dispatch-missing-ws-res'
      | 'dispatch-vault-only-offline'
      | 'dispatch-with-network' = 'list-and-plan';

    const goal = await openGoal(localSeed, provider, (view: CoordinatorView) => {
      const { record, results } = view;
      if (phase === 'list-and-plan') {
        if (record.cards.length === 0) {
          if (results.length === 0) return { toolCalls: [{ name: 'agent_list', arguments: {} }] };
          if (results.length === 1) {
            coordinatorAgentList = results[0];
            return {
              toolCalls: [
                { name: 'goal_card_create', arguments: { description: 'Setup work', priority: 1 } },
              ],
            };
          }
          if (results.length === 2) {
            return { toolCalls: [{ name: 'goal_plan_propose', arguments: proposal(results[1]) }] };
          }
          phase = 'dispatch-missing-vault';
          return { text: 'Proposed initial Plan.' };
        }
        return { text: 'Waiting.' };
      }
      if (record.requests.some(({ state }: { state: string }) => state === 'pending'))
        return { text: 'Waiting for Plan approval.' };
      if (phase === 'dispatch-missing-vault') {
        if (results.length === 0) return dispatchFor(record, 'Try without vault.use.');
        dispatchErrors.push(results[0]);
        return { text: 'Refused missing vault.' };
      }
      if (phase === 'dispatch-missing-ws-res') {
        if (results.length === 0)
          return dispatchFor(record, 'Try without Workspace resource.', {}, [submitRes]);
        dispatchErrors.push(results[0]);
        return { text: 'Refused missing Workspace resource.' };
      }
      if (phase === 'dispatch-vault-only-offline') {
        if (record.tasks.length === 0 && results.length === 0)
          return dispatchFor(record, 'Run with secret only (offline).', {}, [submitRes, wsRes]);
        return { text: 'Dispatched offline with secret.' };
      }
      if (record.tasks.length < 2 && results.length === 0)
        return dispatchFor(record, 'Run with secret and network.', {}, [submitRes, wsRes]);
      return { text: 'Dispatched with secret and network.' };
    });

    // Public `agent.list` stays unchanged (no Plan-right fields), while Coordinator `agent_list` includes them.
    await goal.decide('goal.plan.approve');
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Refused missing vault.');
    const publicAgents = ok(await goal.core().call('agent.list', {}, owner.session)).items as Array<
      Record<string, unknown>
    >;
    const publicPrimary = publicAgents.find((entry) => entry.id === WORKER_AGENT);
    expect(publicPrimary).toBeDefined();
    expect(publicPrimary).not.toHaveProperty('requiredPlanRights');
    expect(publicPrimary).not.toHaveProperty('optionalPlanRights');

    const coordPrimary = (
      coordinatorAgentList as { items: Array<Record<string, unknown>> }
    ).items.find((entry) => entry.id === WORKER_AGENT);
    expect(coordPrimary?.requiredPlanRights).toEqual(['vault.use']);
    expect(coordPrimary?.optionalPlanRights).toEqual(['network.egress']);

    // Text 3 (missing vault.use from Plan, taking precedence even though Task omitted Workspace container).
    expect(dispatchErrors[0]).toEqual({
      code: 'goal_task_not_allowed',
      message:
        'The chosen Agent needs the right vault.use on this Workspace, and the approved Plan does not grant it. Propose a new Plan that grants vault.use on this Workspace container, and wait for approval.',
    });
    expect((await goal.read()).tasks).toEqual([]);

    // Plan v2 grants `vault.use` on Workspace container, but Task omits Workspace container -> Text 4.
    phase = 'dispatch-missing-ws-res';
    await proposeAndApprovePlan(goal, (proposed) => {
      proposed.goalDomain.scope.actions = ['tool.use', 'vault.use'];
      proposed.goalDomain.scope.resources = [...proposed.goalDomain.scope.resources, wsRes];
    });
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Refused missing Workspace resource.');
    expect(dispatchErrors[1]).toEqual({
      code: 'goal_task_not_allowed',
      message:
        'The chosen Agent needs the right vault.use on this Workspace, and this Task request does not name this Workspace container in its policy resources. Include this Workspace container in the Task policy resources and give the work again.',
    });
    expect((await goal.read()).tasks).toEqual([]);

    // With Workspace container included under Plan v2 (vault.use only, NO network.egress),
    // Worker starts with its secret AND zero Sandbox network egress endpoints (offline).
    phase = 'dispatch-vault-only-offline';
    const beforeOffline = await goal.read();
    ok(
      await whenIdle(() =>
        goal.call('goal.intent.revise', {
          ...goal.address,
          intent: 'Write one file offline with secret',
          expectedRevision: beforeOffline.goal.intentRevision,
        })
      )
    );
    const offlineWorker = await goal.worker();
    expect(offlineWorker.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);
    expect(offlineWorker.place.spec.policyIntent.additionalNetworkEndpoints).toEqual([]);
    offlineWorker.say('Done offline.');
    accepted(await offlineWorker.finish());

    // Plan v3 adds `network.egress` on Workspace container -> next Worker gets BOTH secret and Sandbox network!
    phase = 'dispatch-with-network';
    await proposeAndApprovePlan(goal, (proposed) => {
      proposed.goalDomain.scope.actions = ['tool.use', 'vault.use', 'network.egress'];
      proposed.goalDomain.scope.resources = [...proposed.goalDomain.scope.resources, wsRes];
    });
    const onlineWorker = await goal.worker([offlineWorker]);
    expect(onlineWorker.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);
    expect(onlineWorker.place.spec.policyIntent.additionalNetworkEndpoints).toEqual([
      expect.objectContaining({
        host: NOTES_NETWORK.host,
        port: NOTES_NETWORK.port,
        protocol: 'rest',
      }),
    ]);
    onlineWorker.say('Done with setup.');
    accepted(await onlineWorker.finish());
  }, 240_000);
});
