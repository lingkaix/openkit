// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { importFile } from '../test-support/workspace-content.js';

/*
 * A person gives work to a Worker from a conversation. This is how the Web app starts every Worker: as a
 * new Task, with a Worker of the Workspace, or as the next message in the Thread of a Task.
 */

const NEW_TASK = 'new-task-worker';
const OTHER_AGENT = 'agent_other_worker';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator, workspaceId } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const shipped = await readStandingConfig(core, administrator.session, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  });
  if (!shipped.currentRevisionId || !shipped.document) {
    throw new Error(`Expected selected Server Agent configuration for ${WORKER_AGENT}.`);
  }
  const otherKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: OTHER_AGENT,
  };
  const otherPrior = await readStandingConfig(core, administrator.session, otherKey);
  await applyStandingConfig(
    core,
    administrator.session,
    otherKey,
    { ...shipped.document, id: OTHER_AGENT, displayName: 'Other Worker' },
    otherPrior,
    'Publish a second Worker Agent for conversation hand-off.'
  );
  const settingsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const settings = await readStandingConfig(core, administrator.session, settingsKey);
  if (!settings.currentRevisionId || !settings.document) {
    throw new Error('Expected selected Workspace settings.');
  }
  const agents = [
    ...((settings.document.agents as { agentId: string }[] | undefined) ?? []),
    { agentId: OTHER_AGENT },
  ];
  await applyStandingConfig(
    core,
    administrator.session,
    settingsKey,
    { ...settings.document, agents, defaultAgentId: WORKER_AGENT },
    settings,
    'Bind both Worker Agents and keep the shipped default.'
  );
  await core.stop();
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** A person in one conversation. */
async function writer(core: Core, visibility: 'private' | 'workspace') {
  const { workspaceId, owner } = seed.team;
  const call = (operation: string, input: object = {}, requestId?: string) =>
    core.call(operation, { workspaceId, ...input }, owner.session, requestId);
  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility }));
  const targets = async (id: string = threadId) =>
    ok(await call('conversation.targets', { threadId: id })).targets;
  const submit = (input: object, requestId: string = randomUUID()) =>
    call('conversation.submit', { threadId, targetRef: NEW_TASK, ...input }, requestId);
  const threads = async () => ok(await call('thread.list')).items;
  return { threadId, call, targets, submit, threads };
}

const submitTo = (core: Core, input: object, requestId: string) =>
  core.call(
    'conversation.submit',
    { workspaceId: seed.team.workspaceId, targetRef: NEW_TASK, ...input },
    seed.team.owner.session,
    requestId
  );

/** Gives a running Core another logical model that its Worker prefers from now on. */
async function makeDefault(core: Core, id: string): Promise<void> {
  const administrator = seed.team.administrator;
  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gateway = await readStandingConfig(core, administrator.session, gatewayKey);
  if (!gateway.currentRevisionId || !gateway.document) {
    throw new Error('Expected selected Server gateway configuration.');
  }
  const logicalModels = [...(gateway.document.logicalModels as Array<Record<string, unknown>>)];
  const baseModel =
    logicalModels.find((model) => model.id === gateway.document.defaultLogicalModelId) ??
    logicalModels[0]!;
  const routes = (baseModel.routes as object[]).map((route) => ({ ...route, id: `${id}-route` }));
  logicalModels.push({ ...baseModel, id, displayName: 'Other model', routes });
  await applyStandingConfig(
    core,
    administrator.session,
    gatewayKey,
    { ...gateway.document, logicalModels },
    gateway,
    'Offer another logical model as a later default.'
  );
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
  const models = { ...(agent.document.models as Record<string, unknown>) };
  models.preferredLogicalModelId = id;
  if (Array.isArray(models.allowedLogicalModelIds)) {
    models.allowedLogicalModelIds = [...models.allowedLogicalModelIds, id];
  }
  await applyStandingConfig(
    core,
    administrator.session,
    agentKey,
    { ...agent.document, models },
    agent,
    'Prefer the later logical model on the Worker Agent.'
  );
}

/** The Worker Turn that a message started, after its end. */
async function workOf(
  core: Core,
  host: OutsideHost,
  body: { turn: { id: string }; receivingThreadId: string }
) {
  const { workspaceId, owner } = seed.team;
  const task = { workspaceId, threadId: body.receivingThreadId, turnId: body.turn.id };
  const end = await endOfTask(core, host, task, owner);
  const worker = host.turns.find(({ lineage }) => lineage.turnId === task.turnId) as WorkerTurn;
  return { end, worker };
}

/** Holds each Worker in its Turn until the case lets it end. */
function holdWorkers(host: OutsideHost) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.worker = async (turn) => {
    await held;
    await completeTurn(turn);
  };
  return release;
}

describe('a new Task', () => {
  it('runs in a shared Thread of its own, and the conversation shows where the work went', async () => {
    const { core, host } = await openWorkers(seed);
    const { threadId, call, submit, threads } = await writer(core, 'workspace');
    const reply = await submit({ input: 'Fix the build.\nIt fails on Linux.' });
    expect(reply).toMatchObject({
      status: 202,
      body: {
        outcome: 'accepted',
        handoff: null,
        originatingThreadId: threadId,
        targetRef: NEW_TASK,
        turn: { agentId: WORKER_AGENT },
      },
    });
    const { receivingThreadId, turn } = reply.body;
    expect(
      (await threads()).find(({ id }: { id: string }) => id === receivingThreadId)
    ).toMatchObject({
      name: 'Fix the build.',
      visibility: 'workspace',
      parentThreadId: threadId,
    });
    const { end, worker } = await workOf(core, host, reply.body);
    expect(end.status).toBe('completed');
    expect(worker.input).toContain('Fix the build.\nIt fails on Linux.');

    const shown = ok(await call('thread.items', { threadId })).items;
    expect(shown).toMatchObject([
      { type: 'user-message', text: 'Fix the build.\nIt fails on Linux.' },
      { type: 'status', title: 'Task Mode handoff', causationId: turn.id },
    ]);

    // After the Task finishes, conversation.navigation classifies the parent handoff Thread as a
    // conversation ('chat') and the child Worker Thread as a 'task', never 'unknown' ("Needs repair").
    const nav = ok(await call('conversation.navigation')).items as {
      thread: { id: string };
      activity: string;
      state: string;
    }[];
    expect(nav.find(({ thread }) => thread.id === receivingThreadId)).toMatchObject({
      activity: 'task',
      state: 'idle',
    });
    expect(nav.find(({ thread }) => thread.id === threadId)).toMatchObject({
      activity: 'chat',
      state: 'idle',
    });
  });

  it('does not list a failed first Task as finished work on the Workspace dashboard', async () => {
    const { core, host } = await openWorkers(seed);
    host.worker = async (turn) => {
      if (turn.input.includes('Draft a checklist')) {
        await turn.start();
        accepted(await turn.finish({ status: 'failed', stopReason: 'model_error' }));
        return;
      }
      await completeTurn(turn);
    };
    const { threadId, call, submit } = await writer(core, 'workspace');
    const failed = await submit({ input: 'Draft a checklist of three items.' });
    expect(failed.status).toBe(202);
    const failedEnd = await endOfTask(
      core,
      host,
      {
        workspaceId: seed.team.workspaceId,
        threadId: failed.body.receivingThreadId,
        turnId: failed.body.turn.id,
      },
      seed.team.owner
    );
    expect(failedEnd.status).toBe('failed');

    const originItems = ok(await call('thread.items', { threadId })).items as {
      type: string;
      title?: string;
      turnId: string;
    }[];
    const handoff = originItems.find(
      (item) => item.type === 'status' && item.title === 'Task Mode handoff'
    );
    expect(handoff).toBeDefined();
    if (!handoff) throw new Error('The origin conversation did not record the Task handoff.');

    const finished = await submit({ input: 'Write the finished note.' });
    expect(finished.status).toBe(202);
    const finishedEnd = await endOfTask(
      core,
      host,
      {
        workspaceId: seed.team.workspaceId,
        threadId: finished.body.receivingThreadId,
        turnId: finished.body.turn.id,
      },
      seed.team.owner
    );
    expect(finishedEnd.status).toBe('completed');

    const dashboard = ok(await call('workspace.dashboard'));
    const completions = dashboard.recentCompletions as { threadId: string; turnId: string }[];
    expect(completions.map((row) => row.turnId)).not.toContain(handoff.turnId);
    expect(completions.map((row) => row.threadId)).not.toContain(threadId);
    expect(completions.map((row) => row.threadId)).not.toContain(failed.body.receivingThreadId);
    expect(completions.map((row) => row.turnId)).toContain(finished.body.turn.id);
  });

  it('starts one Worker for one request, also when the request comes again', async () => {
    const { core, host } = await openWorkers(seed);
    const { submit, threads } = await writer(core, 'workspace');
    const requestId = randomUUID();
    const first = await submit({ input: 'Do it once.' }, requestId);
    await workOf(core, host, first.body);
    const count = (await threads()).length;
    const again = await submit({ input: 'Do it once.' }, requestId);
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({
      receivingThreadId: first.body.receivingThreadId,
      turn: { id: first.body.turn.id },
    });
    for (const change of [{ input: 'Do it twice.' }, { targetRef: 'internal-role:assistant' }])
      expect(await submit({ input: 'Do it once.', ...change }, requestId)).toMatchObject({
        status: 409,
        body: { code: 'idempotency_key_conflict' },
      });
    expect(host.turns).toHaveLength(1);
    expect(await threads()).toHaveLength(count);
  });

  it('takes nothing out of a private conversation before the person confirms it', async () => {
    const { core, host } = await openWorkers(seed);
    const { submit, targets, threads } = await writer(core, 'private');
    const count = (await threads()).length;
    const toOthers = (await targets()).filter(
      (target: { requiresFileHandoffConfirmation?: boolean }) =>
        target.requiresFileHandoffConfirmation
    );
    expect(toOthers.map(({ kind }: { kind: string }) => kind).sort()).toEqual([
      'new-task-worker',
      'warm-worker',
      'warm-worker',
    ]);
    for (const { targetRef } of toOthers)
      expect(await submit({ input: 'Tell everybody.', targetRef }), targetRef).toMatchObject({
        status: 403,
        body: { code: 'file_handoff_confirmation_required' },
      });
    expect(await threads()).toHaveLength(count);
    expect(host.turns).toEqual([]);

    const reply = await submit({ input: 'Tell everybody.', fileHandoffConfirmed: true });
    expect(reply.status).toBe(202);
    expect((await workOf(core, host, reply.body)).end.status).toBe('completed');
  });

  it('A-POL-53: takes an Artifact of a restricted Thread only to where the same people read', async () => {
    const { core, host } = await openWorkers(seed);
    const { call, submit, targets } = await writer(core, 'workspace');
    const { workspaceId, owner } = seed.team;
    host.worker = async (turn) => {
      await turn.start();
      accepted(
        await turn.tool('openkit-work', 'work_artifact_submit', {
          requestId: randomUUID(),
          path: `/openkit/sessions/${turn.lineage.launchId}/outputs/report.md`,
          kind: 'report',
          title: 'Report',
          mediaType: 'text/markdown',
        })
      );
      accepted(await turn.finish());
    };
    const { body } = await submit({ input: 'Write a report.' });
    expect((await workOf(core, host, body)).end.status).toBe('completed');
    host.worker = completeTurn;
    const source = body.receivingThreadId;
    const shown = ok(await call('thread.items', { threadId: source })).items;
    const { artifactId } = shown.find(
      ({ type }: { type: string }) => type === 'artifact-reference'
    );
    const message = { input: 'Go on.', artifactRefs: [{ artifactId, artifactVersion: 1 }] };
    const open = await submit(message);
    expect(open.status).toBe(202);
    await workOf(core, host, open.body);

    const actions = ['thread.read', 'turn.run'];
    await restrictThread(core, workspaceId, owner, { target: source, readers: [owner], actions });
    const turns = host.turns.length;
    expect(await submit(message)).toMatchObject({
      status: 409,
      body: { code: 'private_artifact' },
    });
    expect(host.turns).toHaveLength(turns);
    const place = ok(await call('thread.create', { name: 'Open', visibility: 'workspace' })).id;
    const revise = (threadId: string) =>
      core.call(
        'artifact.version-commit',
        {
          workspaceId,
          threadId,
          artifactId,
          expectedArtifactVersion: 1,
          title: 'Report',
          summary: null,
          content: { format: 'text', body: 'Second' },
        },
        owner.session
      );
    expect(await revise(place)).toMatchObject({ status: 409, body: { code: 'private_artifact' } });
    expect(ok(await call('thread.items', { threadId: place })).items).toEqual([]);
    const { targetRef } = (await targets(source)).find(
      ({ kind }: { kind: string }) => kind === 'running-worker'
    );
    expect(await submit({ ...message, threadId: source, targetRef })).toMatchObject({
      status: 202,
    });
  });

  it('shows the Artifacts that the person points to', async () => {
    const { core, host } = await openWorkers(seed);
    const { call, submit } = await writer(core, 'workspace');
    const { workspaceId, owner } = seed.team;
    const file = { title: 'Notes', bytes: 'The door is blue.' };
    const { artifactId } = ok(await importFile(core, workspaceId, file, owner.session));
    const artifactRefs = [{ artifactId, artifactVersion: 1 }];
    const { body } = await submit({ input: 'Read this.', artifactRefs });
    await workOf(core, host, body);
    const shown = ok(await call('thread.items', { threadId: body.receivingThreadId })).items;
    expect(shown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'artifact-reference', artifactId, artifactVersion: 1 }),
      ])
    );
    const missing = [{ artifactId, artifactVersion: 2 }];
    expect((await submit({ input: 'Read this.', artifactRefs: missing })).status).toBe(404);
    expect(host.turns).toHaveLength(1);
  });

  it.each(['', ' '])(
    'takes an Artifact without words (%j), and tells the Worker which one it got',
    async (input) => {
      const { core, host } = await openWorkers(seed);
      const { submit, threads } = await writer(core, 'workspace');
      const { workspaceId, owner } = seed.team;
      const file = { title: 'Door notes', bytes: 'The door is blue.' };
      const { artifactId } = ok(await importFile(core, workspaceId, file, owner.session));
      const artifactRefs = [{ artifactId, artifactVersion: 1 }];
      const requestId = randomUUID();
      const reply = await submit({ input, artifactRefs }, requestId);
      expect(reply.status).toBe(202);
      const { end, worker } = await workOf(core, host, reply.body);
      expect(end.status).toBe('completed');
      expect(worker.input).toContain('Door notes');
      const files = [...worker.place.files.values()].map((bytes) => Buffer.from(bytes).toString());
      expect(files).toContainEqual(expect.stringContaining('The door is blue.'));
      const { receivingThreadId } = reply.body;
      expect(
        (await threads()).find(({ id }: { id: string }) => id === receivingThreadId)
      ).toMatchObject({ name: 'Door notes' });
      const again = await submit({ input, artifactRefs }, requestId);
      expect(again.body.turn.id).toBe(reply.body.turn.id);

      expect((await submit({ input })).status).toBe(400);
      expect(host.turns).toHaveLength(1);
    }
  );

  it('runs with the model that was accepted, also when another one is the default by then', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { submit, targets } = await writer(core, 'workspace');
    const { defaultLogicalModelId: logicalModelId } = (await targets()).find(
      ({ kind }: { kind: string }) => kind === NEW_TASK
    );
    await host.disconnect();
    const requestId = randomUUID();
    const { body } = await submit({ input: 'Choose for me.' }, requestId);
    expect(body).toMatchObject({ logicalModelId, turn: { logicalModelId } });

    await core.kill();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await makeDefault(next, 'other-model');
    const later = await writer(next, 'workspace');
    const offered = (await later.targets()).find(({ kind }: { kind: string }) => kind === NEW_TASK);
    expect(offered.defaultLogicalModelId).toBe('other-model');
    const again = (input: object) =>
      submitTo(
        next,
        { threadId: body.originatingThreadId, input: 'Choose for me.', ...input },
        requestId
      );
    expect((await again({})).body).toMatchObject({ logicalModelId, turn: { id: body.turn.id } });
    // The person left the choice open, so the same words with a choice are another request.
    expect(await again({ logicalModelId })).toMatchObject({
      status: 409,
      body: { code: 'idempotency_key_conflict' },
    });
    await host.connect();
    const task = { workspaceId, threadId: body.receivingThreadId, turnId: body.turn.id };
    expect((await endOfTask(next, host, task, owner)).status).toBe('completed');
    expect(host.turns[0]?.package.llm.preferredLogicalModelId).toBe(logicalModelId);
  });

  it('starts after Core stopped before the Host was there', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    const { submit } = await writer(core, 'workspace');
    await host.disconnect();
    const { body } = await submit({ input: 'Wait for the Host.' });
    await core.kill();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    const task = { workspaceId, threadId: body.receivingThreadId, turnId: body.turn.id };
    expect((await endOfTask(next, host, task, owner)).status).toBe('completed');
    expect(host.turns).toHaveLength(1);
  });
});

it('starts exactly the Worker of the Workspace that the person chose', async () => {
  const { core, host } = await openWorkers(seed);
  const { submit, targets } = await writer(core, 'workspace');
  const chosen = (await targets()).find(({ kind }: { kind: string }) => kind === 'warm-worker');
  expect(chosen).toMatchObject({ label: 'Other Worker', availability: 'available' });
  const reply = await submit({ input: 'Do it your way.', targetRef: chosen.targetRef });
  expect(reply).toMatchObject({ status: 202, body: { turn: { agentId: OTHER_AGENT } } });
  const { end, worker } = await workOf(core, host, reply.body);
  expect(end.status).toBe('completed');
  expect(worker.package.agent.agentId).toBe(OTHER_AGENT);
});

describe('the Worker of a Thread', () => {
  it('gets the next message in the same Thread, and keeps its name between messages', async () => {
    const { core, host } = await openWorkers(seed);
    const release = holdWorkers(host);
    const { submit, targets, threads } = await writer(core, 'workspace');
    const { body } = await submit({ input: 'Begin.' });
    const threadId = body.receivingThreadId;
    const here = async () =>
      (await targets(threadId)).find(({ kind }: { kind: string }) => kind === 'running-worker');
    await eventually('the Worker', async () => host.turns[0], host);
    const busy = await here();
    expect(busy).toMatchObject({ availability: 'busy', activeTurnId: body.turn.id });
    const { targetRef } = busy;
    expect(await submit({ threadId, targetRef, input: 'Go on.' })).toMatchObject({
      status: 409,
      body: { code: 'thread_busy' },
    });

    release();
    const first = await workOf(core, host, body);
    expect(await here()).toMatchObject({
      targetRef,
      availability: 'available',
      activeTurnId: null,
    });
    const count = (await threads()).length;
    const reply = await submit({ threadId, targetRef, input: 'Go on.' });
    expect(reply).toMatchObject({ status: 202, body: { receivingThreadId: threadId } });
    const second = await workOf(core, host, reply.body);
    expect(second.end.status).toBe('completed');
    expect(second.worker.input).toContain('Go on.');
    expect(second.worker.place.session.resume).toMatchObject({
      locator: first.worker.lineage.launchId,
    });
    expect(await threads()).toHaveLength(count);
  });

  it('is not there in a Thread where no Worker has worked', async () => {
    const { core } = await openWorkers(seed);
    const { threadId, submit, targets } = await writer(core, 'workspace');
    expect((await targets()).map(({ kind }: { kind: string }) => kind)).not.toContain(
      'running-worker'
    );
    const targetRef = `running-worker:${threadId}:${WORKER_AGENT}`;
    expect(await submit({ input: 'Go on.', targetRef })).toMatchObject({
      status: 409,
      body: { code: 'target_missing' },
    });
  });
});
