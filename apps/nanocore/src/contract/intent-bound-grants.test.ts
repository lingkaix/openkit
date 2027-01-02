// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { arrangeToolRestriction } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  readStandingConfig,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import {
  type CoordinatorView,
  confirmCascade,
  dispatchFor,
  openGoal,
  patient,
  toolResource,
  whenIdle,
  workerDelegation,
} from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import { mcpToolDef } from '../test-support/mcp-action-fixture.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  eventually,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { openOperator, registerTool } from '../test-support/stored-credentials.js';
import { SECRET_FILE, type StoredSecret, storeSecret } from '../test-support/worker-secret.js';
import { reportOf, SUBMIT, useTool } from '../test-support/worker-tools.js';
import { contentDigest } from '../test-support/workspace-content.js';
import { agentDeliveryOperations } from '../turns/agent-delivery-operations.js';

/*
 * Contract of docs/core/policy.md (`A-POL-91`–`A-POL-95`, `A-POL-104`, `A-POL-107`, `A-POL-118`)
 * and docs/core/work-model.md for Goal Task intent-bound grants (`gh-698`):
 * - Revised Goal intent preserves running Workers, steering, continuations, and granted approvals.
 * - A wider delegation preserves running work; a narrower or expired delegation stops effects,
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
const delayed = Promise.withResolvers<void>();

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
  administrator: Person,
  options: {
    readonly withSecret?: boolean;
    readonly withNetwork?: boolean;
    readonly withMcp?: boolean;
  }
): Promise<void> {
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    const primaryKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: WORKER_AGENT,
    };
    const currentPrimary = await readStandingConfig(core, administrator.session, primaryKey);
    const primary = structuredClone(currentPrimary.document);
    primary.sandbox = {
      ...(primary.sandbox ?? {}),
      credentialDeclarations: options.withSecret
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
        : [],
      network: options.withNetwork ? [NOTES_NETWORK] : [],
    };
    primary.mcp = options.withMcp ? [{ id: SERVER }] : [];
    await applyStandingConfig(
      core,
      administrator.session,
      primaryKey,
      primary,
      currentPrimary,
      'Configure primary Agent for intent-bound grants fixture'
    );

    const secondKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent',
      instanceId: SECOND_AGENT,
    };
    const currentSecond = await readStandingConfig(core, administrator.session, secondKey);
    const second = structuredClone(primary);
    second.id = SECOND_AGENT;
    second.displayName = 'Second Codex';
    second.sandbox.credentialDeclarations = [];
    second.sandbox.network = [];
    await applyStandingConfig(
      core,
      administrator.session,
      secondKey,
      second,
      currentSecond,
      'Configure second Agent for intent-bound grants fixture'
    );

    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const currentWs = await readStandingConfig(core, administrator.session, wsKey);
    const wsDoc = currentWs.document ?? { schemaVersion: 2 };
    await applyStandingConfig(
      core,
      administrator.session,
      wsKey,
      {
        ...wsDoc,
        agents: [
          {
            agentId: WORKER_AGENT,
            ...(options.withSecret
              ? {
                  credentialBindings: [
                    { requirementId: 'github-token', vaultGrantId: secret.grantId },
                  ],
                }
              : {}),
          },
          { agentId: SECOND_AGENT },
        ],
      },
      currentWs,
      'Configure Workspace Agent bindings for intent-bound grants fixture'
    );
  } finally {
    await core.stop();
  }
}

async function registerTeamMcp(dataRoot: string, administrator: Person): Promise<void> {
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const operator = await openOperator(core, administrator);
  await registerTool(core, operator, { kind: 'server' }, upstream.url);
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
        actionMcpTarget: { serverId: SERVER, endpoint: upstream.url, slot: 'token' },
      },
      operator
    )
  );
  const { entry, readSet, credentialBindings } = ok(
    await core.call('administration.server-mcp-read', { mcpId: SERVER }, operator)
  );
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId: SERVER,
        expectedReadSet: readSet,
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

async function reviseDelegation(
  goal: Awaited<ReturnType<typeof openGoal>>,
  rights: Parameters<typeof workerDelegation>[2],
  secondAgent = false
): Promise<void> {
  const { intent, intentRevision } = (await goal.read()).goal;
  const delegation = workerDelegation(goal.workspaceId, goal.address.goalId, rights);
  if (secondAgent) delegation.scope.subjects.push({ kind: 'agent', id: SECOND_AGENT });
  ok(
    await goal.call('goal.intent.revise', {
      ...goal.address,
      intent,
      expectedRevision: intentRevision,
      delegation,
    })
  );
}

beforeAll(async () => {
  upstream = await createMcpHttpStub({
    toolNames: ['echo'],
    delayedResult: delayed.promise,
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

/** Give the same Agent and Tool two possible targets. Only the live Maps subtree is delegated. */
async function scopedWork() {
  const { workspaceId, owner, administrator } = seed.team;
  const root = await copyRoot(seed.team.dataRoot);
  await configureAgents(root, workspaceId, administrator, { withMcp: true });
  const localSeed = { ...seed, team: { ...seed.team, dataRoot: root } };
  const resources = [toolResource(workspaceId, 'echo', SERVER)];
  const responses: unknown[] = [];
  const goal = await openGoal(
    localSeed,
    provider,
    ({ record, results }) => {
      if (record.goal.intentRevision !== 1 || record.tasks.length || results.length >= 2)
        return { text: 'The board is current.' };
      if (results.length) responses.push(results[0]);
      const description = results.length ? 'Coast' : 'Notes';
      const target = record.cards.find(
        (card: { description: string }) => card.description === description
      );
      return dispatchFor(
        record,
        `Check ${description}.`,
        {
          cardId: target.cardId,
          cardRevision: target.revision,
        },
        resources
      );
    },
    owner,
    { resources }
  );
  const [maps] = (await goal.selectCard('Maps')).cards;
  const notes = (await goal.selectCard('Notes')).cards.find(
    (card: { description: string }) => card.description === 'Notes'
  );
  const selected = await goal.selectCard('Coast', { parentCardId: maps.cardId });
  const coast = selected.cards.find(
    (card: { description: string }) => card.description === 'Coast'
  );
  const intent = selected.goal.intent;
  const delegation = {
    ...workerDelegation(workspaceId, goal.address.goalId, { resources }),
    rootCardId: maps.cardId,
  };
  const revision = { ...goal.address, intent, expectedRevision: 0, delegation };
  const changed = ok(await goal.call('goal.intent.revise', revision));
  expect(changed.goal.intentHistory[1].delegation.source.rootCardId).toBe(maps.cardId);
  const worker = await goal.worker();
  expect(responses).toMatchObject([{ code: 'goal_task_not_allowed' }]);
  expect(worker.input).toContain('Check Coast.');
  expect((await goal.read()).tasks).toMatchObject([
    { cardId: coast.cardId, threadId: worker.lineage.threadId },
  ]);
  return { goal, intent, coast, notes, worker };
}

describe('Goal Task intent-bound grants (gh-698)', () => {
  it('A-WRK-20: a mention from another card waits for its holder and only that Worker consumes it once', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, administrator, {});
    const tool = 'work_goal_entry_add';
    const resources = [toolResource(workspaceId, tool)];
    const idle = () => ({ text: 'Awaiting the next request.' });
    const goal = await openGoal(
      { ...seed, team: { ...seed.team, dataRoot: root } },
      provider,
      idle,
      owner,
      { resources }
    );
    const { goalId } = goal.address;
    const delegation = workerDelegation(workspaceId, goalId, { resources });
    delegation.scope.subjects.push({ kind: 'agent', id: SECOND_AGENT });
    ok(
      await goal.call('goal.intent.revise', {
        ...goal.address,
        intent: 'Prepare the guide',
        expectedRevision: 0,
        delegation,
      })
    );
    const select = async (description: string) =>
      (await goal.selectCard(description)).cards.find(
        (card: { description: string }) => card.description === description
      );
    const maps = await select('Draw the maps');
    const index = await select('Check the index');
    const cover = await select('Draw the cover');
    const start = async (
      card: { cardId: string; revision: number; description: string },
      agentId: string,
      threadId?: string
    ) => {
      const seen = [...goal.host.turns];
      const { changeRevision } = (await goal.read()).goal;
      let sent = false;
      let refusal: string | undefined;
      goal.follow(({ record, results }) => {
        if (sent && results[0]?.code) refusal = results[0].code;
        if (sent || results.length || record.goal.changeRevision <= changeRevision) return idle();
        sent = true;
        return dispatchFor(
          record,
          card.description,
          {
            cardId: card.cardId,
            cardRevision: card.revision,
            agentId,
            ...(threadId ? { threadId } : {}),
          },
          resources
        );
      });
      ok(
        await goal.call('goal.entry.add', {
          ...goal.address,
          entry: { kind: 'note', goalId, cardId: null, cardRevision: null, body: card.description },
        })
      );
      const worker = await eventually(
        `start ${card.description}`,
        async () => {
          if (refusal) throw new Error(`Dispatch of ${card.description} failed: ${refusal}`);
          const { tasks } = await goal.read();
          const target = tasks.find((task: { cardId: string }) => task.cardId === card.cardId);
          const latest = target?.turns.at(-1);
          if (!latest || seen.some((turn) => turn.lineage.turnId === latest.turnId))
            return undefined;
          if (latest.completedAt) {
            const { status, error } = await goal.turn(target.threadId, latest.turnId);
            throw new Error(
              `Before Worker start for ${card.description}: ${status} (${error?.code ?? 'no error code'}).`
            );
          }
          return goal.host.turns.find((turn) => turn.lineage.turnId === latest.turnId);
        },
        goal.host
      );
      goal.follow(idle);
      return worker;
    };
    const finish = async (worker: WorkerTurn) => {
      worker.say('I have finished my part.');
      accepted(await worker.finish());
      await expect
        .poll(
          async () => (await goal.turn(worker.lineage.threadId, worker.lineage.turnId)).status,
          patient
        )
        .toBe('completed');
    };
    const marker = 'Index only: put Seaford under the coastal route.';
    const author = await start(maps, WORKER_AGENT);
    const entry = {
      goalId,
      kind: 'note',
      cardId: maps.cardId,
      cardRevision: maps.revision,
      body: marker,
      mentions: [{ kind: 'card-role', cardId: index.cardId, role: 'holder' }],
    };
    expect(await useTool(author, tool, { requestId: randomUUID(), entry })).not.toHaveProperty(
      'code'
    );
    const source = (await goal.items(author.lineage.threadId)).find(
      (item: { goalEntry?: { body: string } }) => item.goalEntry?.body === marker
    );
    expect(source).toMatchObject({
      turnId: author.lineage.turnId,
      goalEntry: { ...entry, author: { kind: 'agent', id: WORKER_AGENT } },
    });
    await finish(author);
    const sibling = await start(cover, WORKER_AGENT);
    expect(sibling.input).not.toContain(marker);
    const withheld = 'Do not forward the unpublished cover caption.';
    const privateEntry = {
      ...entry,
      cardId: cover.cardId,
      cardRevision: cover.revision,
      body: withheld,
    };
    expect(
      await useTool(sibling, tool, { requestId: randomUUID(), entry: privateEntry })
    ).not.toHaveProperty('code');
    await finish(sibling);
    const closed = sibling.lineage.threadId;
    const readCover = () => goal.as(seed.team.member)('thread.items', { threadId: closed });
    expect(ok(await readCover()).items).toContainEqual(
      expect.objectContaining({ goalEntry: expect.objectContaining(privateEntry) })
    );
    await restrictThread(goal.core(), workspaceId, owner, { target: closed, readers: [owner] });
    expect([403, 404]).toContain((await readCover()).status);
    expect(await goal.items(closed)).toContainEqual(
      expect.objectContaining({ goalEntry: expect.objectContaining(privateEntry) })
    );
    const receiver = await start(index, SECOND_AGENT);
    const occurrenceId = `mention:${source.id}:card-role:${index.cardId}:holder`;
    expect(receiver.input.split(marker)).toHaveLength(2);
    expect(receiver.input).not.toContain(withheld);
    const context = `context/${workerSessionInputPaths(receiver.lineage.launchId).contextRelativePath}/goal-card-context.md`;
    expect(receiver.place.files.has(context)).toBe(true);
    const cardContext = receiver.place.files.get(context)!.toString('utf8');
    expect(cardContext).not.toContain(marker);
    expect(cardContext).not.toContain(withheld);
    accepted(await receiver.consume(receiver.input));
    await finish(receiver);
    const next = await start(index, SECOND_AGENT, receiver.lineage.threadId);
    expect(next.input).not.toContain(marker);
    expect(next.input).not.toContain(withheld);
    await finish(next);
    const { dataRoot } = goal.core();
    await goal.host.disconnect();
    await goal.core().stop();
    try {
      const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
      const receipt = await getCoreStorageClient(dataRoot).read(
        target,
        agentDeliveryOperations.ops.read,
        { workspaceId, occurrenceId, caller: CORE_CALLER }
      );
      expect(receipt).toMatchObject({
        source: {
          kind: 'mention',
          sourceRef: `item:${source.id}`,
          actor: { kind: 'agent', id: WORKER_AGENT },
        },
        state: 'delivered',
        deliveryMode: 'next-input',
        recipientAgentId: SECOND_AGENT,
        recipientThreadId: receiver.lineage.threadId,
        recipientTurnId: receiver.lineage.turnId,
        consumedInputDigest: contentDigest(receiver.input),
      });
    } finally {
      await shutdownCoreStorageClient(dataRoot);
    }
  }, 240_000);

  it('A-MED-27: withdrawing responsibility during an admitted Tool call blocks the next effect', async () => {
    const { goal, worker, intent } = await scopedWork();
    const inFlight = callTeamEcho(worker, 'delayed');
    try {
      await expect.poll(() => received, { timeout: 8000 }).toEqual(['delayed']);
      const withdrawn = ok(
        await goal.call('goal.intent.revise', {
          ...goal.address,
          intent,
          expectedRevision: 1,
          delegation: null,
        })
      );
      expect(withdrawn.goal.delegationRevision).toBeNull();
    } finally {
      delayed.resolve();
      await inFlight;
    }
    const refused = await callTeamEcho(worker, 'after-withdrawal');
    expect(refused.structuredContent).toMatchObject({ code: 'tool_unavailable' });
    expect(received).toEqual(['delayed']);
  }, 180_000);

  it('A-POL-91: moving the live card outside the delegated subtree removes Tool access without changing the grant', async () => {
    const { goal, worker, coast, notes } = await scopedWork();
    await callTeamEcho(worker, 'inside-maps');
    expect(received).toEqual(['inside-maps']);
    const before = await goal.read();
    const moved = ok(
      await goal.call('goal.card.edit', {
        ...goal.address,
        cardId: coast.cardId,
        expectedRevision: coast.revision,
        description: coast.description,
        parentCardId: notes.cardId,
      })
    );
    expect(moved.goal.intentHistory).toEqual(before.goal.intentHistory);
    expect(moved.cards).toContainEqual(
      expect.objectContaining({ cardId: coast.cardId, parentCardId: notes.cardId })
    );
    const refused = await callTeamEcho(worker, 'outside-maps');
    expect(refused.structuredContent).toMatchObject({ code: 'tool_unavailable' });
    expect(received).toEqual(['inside-maps']);
  }, 180_000);

  it('keeps running work across revised intent and wider delegation, and stops effects, steering, continuations, and post-restart approvals when narrowed or expired', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, administrator, { withSecret: true, withMcp: true });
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

    const actions = ['turn.run', 'tool.use', 'vault.use'];
    const resources = [submitRes, echoRes, questionRes, wsRes];
    const goal = await openGoal(
      localSeed,
      provider,
      (view: CoordinatorView) => {
        return view.record.tasks.length + view.results.length === 0
          ? dispatchFor(view.record, 'Work within the delegation.', {}, resources)
          : { text: 'Given.' };
      },
      owner,
      { actions, resources }
    );

    await goal.selectCard('Work');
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
    const [{ useId }] = ok(
      await goal.core().call('vault.use-list', { workspaceId }, administrator.session)
    ).vaultUseRecords.filter(
      (use: { outcome: string; deliveredAt: string | null }) =>
        use.outcome === 'succeeded' && use.deliveredAt !== null
    );
    const replaceRequestId = randomUUID();
    ok(
      await goal.core().call(
        'vault.binding-replace',
        {
          workspaceId,
          bindingThreadId: threadId,
          useId,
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

    // 2. Adding a second Agent does not remove rights from the running Worker.
    await reviseDelegation(goal, { actions, resources }, true);
    ok(
      await goal.call('task.steer', {
        threadId,
        turnId,
        input: 'Keep working within the wider delegation.',
      })
    );
    expect(goal.host.commands.filter(({ operation }) => operation === 'turn.steer')).toHaveLength(
      2
    );

    // Ask a question and finish Turn 1 -> answering starts an outcome continuation Turn under the wider delegation.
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

    // 3. Trigger a pending `echo` approval on Turn 2, then withdraw only `echo`.
    const approvalBeforeNarrow = await callTeamEcho(worker2, 'blocked-after-narrow');
    const pending2 = approvalBeforeNarrow.structuredContent?.requestId as string;
    expect(typeof pending2).toBe('string');

    await reviseDelegation(goal, { actions, resources: [submitRes, questionRes, wsRes] }, true);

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
    // Core takes the answer, and refuses the call that it was for.
    expect(grantedAfterNarrow.status, grantedAfterNarrow.raw).toBe(200);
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

    // Answering the waiting question under the narrowed delegation must NOT launch a continuation Sandbox.
    const turnsBeforeAnswer = goal.host.turns.length;
    ok(
      await goal.call('question.answer', {
        threadId,
        userInputRequestId: q2Id,
        answers: { confirm: ['yes'] },
      })
    );
    // No Worker may have the answer, so Core puts it on a completed Turn that runs no agent (A-PRT-70).
    // A continuation that starts and is refused later would show a failed Turn.
    // The Turn of the Worker that asked is completed too, so the answer must not be on that one.
    await expect
      .poll(async () => {
        const answer = (await goal.items(threadId)).find(
          (item: { type: string; userInputRequestId?: string }) =>
            item.type === 'user-input-response' && item.userInputRequestId === q2Id
        );
        return answer && (await goal.turn(threadId, answer.turnId));
      }, patient)
      .toMatchObject({
        id: expect.not.stringContaining(worker2.lineage.turnId),
        status: 'completed',
        agentId: null,
      });
    expect(goal.host.turns.length).toBe(turnsBeforeAnswer);

    // Human `task.start` continuation under the narrowed delegation is refused before any Turn is created.
    const itemsBeforeRefusedStart = await goal.items(threadId);
    expect(
      await goal.call('task.start', { threadId, input: 'Continue after narrowing.' })
    ).toMatchObject({ status: 403, body: { code: 'goal_task_not_allowed' } });
    expect(await goal.items(threadId)).toHaveLength(itemsBeforeRefusedStart.length);

    // 4. Restore the right for five minutes and queue a human continuation while the Host is offline.
    // Core starts again after that time, and the queued continuation does not launch.
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    await reviseDelegation(goal, { actions, resources, notAfter: expiresAt });
    await goal.host.disconnect();
    const queued = ok(
      await goal.call('task.start', {
        threadId,
        agentId: WORKER_AGENT,
        input: 'Queued before delegation expiry.',
      })
    );
    const queuedTurnId = queued.turn.id as string;
    await goal.crash();
    await goal.restart({ daysLater: 6 / 1_440 });
    await goal.host.connect();
    await expect
      .poll(async () => (await goal.turn(threadId, queuedTurnId)).status, patient)
      .toBe('failed');
    expect(await goal.turn(threadId, queuedTurnId)).toMatchObject({
      status: 'failed',
      error: {
        code: 'goal_task_not_allowed',
        message: expect.stringContaining('no active unexpired delegation'),
      },
    });
    expect(goal.host.turns.length).toBe(turnsBeforeAnswer);
    expect(
      await goal.call('task.start', { threadId, input: 'Continue after expiry.' })
    ).toMatchObject({
      status: 403,
      body: {
        code: 'goal_task_not_allowed',
        message: expect.stringContaining('no active unexpired delegation'),
      },
    });
  }, 300_000);

  it('refuses non-responsible continuations before a Turn exists and reuses 409 card_cancelled on cancelled Cards', async () => {
    const { workspaceId, owner, member, administrator } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, administrator, { withSecret: true, withMcp: false });
    const localSeed: WorkerSeed = { ...seed, team: { ...seed.team, dataRoot: root } };
    const wsRes = workspaceResource(workspaceId);
    const submitRes = toolResource(workspaceId, SUBMIT);

    const goal = await openGoal(
      localSeed,
      provider,
      (view: CoordinatorView) => {
        return view.record.tasks.length + view.results.length === 0
          ? dispatchFor(view.record, 'Work on the Card.', {}, [submitRes, wsRes])
          : { text: 'Given.' };
      },
      owner,
      { actions: ['turn.run', 'tool.use', 'vault.use'], resources: [submitRes, wsRes] }
    );

    await goal.selectCard('Work');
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

    // Responsible person naming an Agent outside the delegation is refused before any Turn is created.
    expect(
      await goal.call('task.start', {
        threadId,
        agentId: SECOND_AGENT,
        input: 'Run an unapproved Agent.',
      })
    ).toMatchObject({ status: 403, body: { code: 'goal_task_not_allowed' } });
    expect((await goal.read()).tasks[0].turns).toHaveLength(turnsBefore);

    // Responsible person CAN continue with the delegated Agent.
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
    const uses = ok(
      await goal.core().call('vault.use-list', { workspaceId }, administrator.session)
    ).vaultUseRecords;
    const latestUse = uses.find(
      (entry: { launchId: string | null; outcome: string; deliveredAt: string | null }) =>
        entry.launchId === worker2.lineage.launchId &&
        entry.outcome === 'succeeded' &&
        entry.deliveredAt !== null
    );
    // The cancelled Card ends its Worker, and a Worker that is about to end gets no new file.
    await expect
      .poll(
        () => goal.host.commands.filter(({ operation }) => operation === 'turn.interrupt').length,
        patient
      )
      .toBe(1);
    const delivered = worker2.place.secretFiles.get(SECRET_FILE);
    expect(delivered).toBeDefined();
    const cancelReplaceId = randomUUID();
    const replaceAfterCancel = await goal.core().call(
      'vault.binding-replace',
      {
        workspaceId,
        bindingThreadId: threadId,
        useId: latestUse.useId,
        materialVersion: 2,
        requestId: cancelReplaceId,
      },
      administrator.session,
      cancelReplaceId
    );
    expect(replaceAfterCancel).toMatchObject({
      status: 409,
      body: { code: 'credential_binding_not_live' },
    });
    expect(worker2.place.secretFiles.get(SECRET_FILE)).toBe(delivered);
    const usesAfter = ok(
      await goal.core().call('vault.use-list', { workspaceId }, administrator.session)
    ).vaultUseRecords;
    expect(usesAfter.find(({ useId }: { useId: string }) => useId === latestUse.useId)).toEqual(
      latestUse
    );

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

  it('exposes required and optional delegation rights only to the Coordinator, enforces vault.use at dispatch and gates Sandbox network by network.egress', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const root = await copyRoot(seed.team.dataRoot);
    await configureAgents(root, workspaceId, administrator, {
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
      | 'dispatch-missing-vault'
      | 'dispatch-missing-ws-res'
      | 'dispatch-vault-only-offline'
      | 'dispatch-with-network' = 'dispatch-missing-vault';

    const goal = await openGoal(localSeed, provider, (view: CoordinatorView) => {
      const { record, results } = view;
      if (phase === 'dispatch-missing-vault') {
        if (results.length === 0) return { toolCalls: [{ name: 'agent_list', arguments: {} }] };
        coordinatorAgentList = results[0];
        if (results.length === 1) return dispatchFor(record, 'Try without vault.use.');
        dispatchErrors.push(results[1]);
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

    // Separate the creation wake from the selection so each refusal has one dispatch attempt.
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('No card selected.');
    // Only Coordinator discovery exposes the delegation requirements.
    await goal.selectCard('Setup work');
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Refused missing vault.');
    const publicAgents = ok(await goal.core().call('agent.list', {}, owner.session)).items as Array<
      Record<string, unknown>
    >;
    const publicPrimary = publicAgents.find((entry) => entry.id === WORKER_AGENT);
    expect(publicPrimary).toBeDefined();
    expect(publicPrimary).not.toHaveProperty('requiredDelegationRights');
    expect(publicPrimary).not.toHaveProperty('optionalDelegationRights');

    const coordPrimary = (
      coordinatorAgentList as { items: Array<Record<string, unknown>> }
    ).items.find((entry) => entry.id === WORKER_AGENT);
    expect(coordPrimary?.requiredDelegationRights).toEqual(['vault.use']);
    expect(coordPrimary?.optionalDelegationRights).toEqual(['network.egress']);

    // Missing delegation takes precedence over an omitted Task resource.
    expect(dispatchErrors[0]).toEqual({
      code: 'goal_task_not_allowed',
      message: expect.stringMatching(/vault\.use.*delegation does not grant/),
    });
    expect((await goal.read()).tasks).toEqual([]);

    // A delegation does not replace the Task's own declaration.
    phase = 'dispatch-missing-ws-res';
    const actions = ['turn.run', 'tool.use', 'vault.use'];
    const resources = [submitRes, wsRes];
    await reviseDelegation(goal, { actions, resources });
    await expect
      .poll(async () => (await goal.items(goal.address.threadId)).at(-1)?.text, patient)
      .toBe('Refused missing Workspace resource.');
    expect(dispatchErrors[1]).toEqual({
      code: 'goal_task_not_allowed',
      message: expect.stringMatching(/vault\.use.*Task request does not name this Workspace/),
    });
    expect((await goal.read()).tasks).toEqual([]);

    // With the Workspace container included (vault.use only, no network.egress),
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

    // Adding network.egress on the same container enables the configured endpoint.
    phase = 'dispatch-with-network';
    await reviseDelegation(goal, { actions: [...actions, 'network.egress'], resources });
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
