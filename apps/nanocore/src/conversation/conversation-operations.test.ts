// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { contentDigest, importFile } from '../test-support/workspace-content.js';

const targetRef = 'internal-role:assistant';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let own: { readonly workspaceId: string; readonly threadId: string };
let shared: typeof own;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
  const { workspaceId, owner } = team;
  const open = async (input: object) => ({
    workspaceId,
    threadId: ok(await core.call('thread.create', { workspaceId, ...input }, owner.session))
      .id as string,
  });
  own = await open({ name: 'Mine' });
  shared = await open({ name: 'Ours', visibility: 'workspace' });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const submit = (input: object, requestId: string = randomUUID(), person = team.owner) =>
  core.call('conversation.submit', { ...own, targetRef, ...input }, person.session, requestId);

it('answers with the conversation so far, once for each request', async () => {
  provider.answer = () => ({ text: 'Forty-two.' });
  const requestId = randomUUID();
  const first = await submit({ input: 'What is the number?' }, requestId);
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({
    outcome: 'answered',
    receivingThreadId: own.threadId,
    turn: { status: 'completed', agentId: 'quick-chat' },
    item: { type: 'assistant-message', text: 'Forty-two.' },
  });
  const asked = provider.requests.length;
  expect((await submit({ input: 'What is the number?' }, requestId)).body).toEqual(first.body);
  expect(provider.requests).toHaveLength(asked);
  expect(await submit({ input: 'Another question' }, requestId)).toMatchObject({
    status: 409,
    body: { code: 'idempotency_key_conflict' },
  });

  ok(await submit({ input: 'And why?' }));
  expect(provider.requests.at(-1)?.raw).toContain('Forty-two.');
});

it('Internal Role Tool Identity And Admission: the Assistant prompt names Tools as the wire offers them', async () => {
  provider.answer = () => ({ text: 'Ready.' });
  ok(await submit({ input: 'Are you ready?' }));
  expectPromptToolAgreement(provider.requests.at(-1)!, [
    'knowledge.ask',
    'memory.ask',
    'memory.tell',
  ]);
});

it('shows an Artifact that the person points to, and gives the model its start', async () => {
  provider.answer = () => ({ text: 'I see it.' });
  const { workspaceId, owner } = team;
  const file = { title: 'Notes', bytes: `The launch code is pelican.` };
  const imported = ok(await importFile(core, workspaceId, file, owner.session));
  const { artifactId } = imported;
  const artifactRefs = [{ artifactId, artifactVersion: 1 }];
  const { turn } = ok(await submit({ input: 'What does it say?', artifactRefs }));
  expect(turn.items.map(({ type }: { type: string }) => type)).toEqual([
    'user-message',
    'artifact-reference',
    'assistant-message',
  ]);
  expect(turn.items[1]).toMatchObject({ artifactId, artifactVersion: 1, title: 'Notes' });
  expect(provider.requests.at(-1)?.raw).toContain('pelican');

  const asked = provider.requests.length;
  const missing = [{ artifactId, artifactVersion: 2 }];
  expect((await submit({ input: 'And this?', artifactRefs: missing })).status).toBe(404);
  expect(provider.requests).toHaveLength(asked);

  // Two versions of one Artifact are two selections, in the order of the person.
  const revised = {
    ...own,
    artifactId,
    expectedArtifactVersion: 1,
    title: 'Notes',
    summary: null,
    content: { format: 'markdown', body: 'The launch code is heron.' },
  };
  expect((await core.call('artifact.version-commit', revised, owner.session)).status).toBe(201);
  const both = [2, 1].map((artifactVersion) => ({ artifactId, artifactVersion }));
  const compared = ok(await submit({ input: 'What changed?', artifactRefs: both }));
  expect(
    compared.turn.items
      .filter(({ type }: { type: string }) => type === 'artifact-reference')
      .map((item: { artifactVersion: number }) => item.artifactVersion)
  ).toEqual([2, 1]);
  expect(provider.requests.at(-1)?.raw).toMatch(/heron.*pelican/s);
});

it('refuses each change of a message that was sent before', async () => {
  provider.answer = () => ({ text: 'Yes.' });
  const requestId = randomUUID();
  const message = { input: 'Is it done?' };
  const first = ok(await submit(message, requestId));
  const asked = provider.requests.length;
  const file = { name: 'a.txt', mediaType: 'text/plain', sizeBytes: 1 };
  for (const change of [
    { fileInputs: [{ ...file, contentDigest: contentDigest('a') }] },
    { fileHandoffConfirmed: true },
    { workerStorageChoice: { kind: 'fresh' } },
    { targetRef: 'new-task-worker' },
    { reasoningEffort: 'high' },
    { input: 'Is it done yet?' },
  ])
    expect([change, await submit({ ...message, ...change }, requestId)]).toMatchObject([
      change,
      { status: 409, body: { code: 'idempotency_key_conflict' } },
    ]);
  expect(ok(await submit(message, requestId))).toEqual(first);
  expect(provider.requests).toHaveLength(asked);
});

it('runs a Tool with what the person may do, and only the offered ones', async () => {
  const offered: string[] = [];
  let dashboardResult: Record<string, unknown> | null = null;
  provider.answer = (request) => {
    const toolResult = lastToolResult(request);
    if (toolResult !== undefined) {
      dashboardResult = toolResult as Record<string, unknown>;
      const workspaceId = (dashboardResult?.workspace as { id?: string } | undefined)?.id ?? 'none';
      return { text: `Saw ${workspaceId}` };
    }
    offered.push(
      ...request.body.tools.map((tool: { function: { name: string } }) => tool.function.name)
    );
    return { toolCalls: [{ name: 'workspace_dashboard', arguments: {} }] };
  };
  const reply = ok(await submit({ input: 'How is the Workspace?' }));
  expect(reply).toMatchObject({
    outcome: 'answered',
    item: { type: 'assistant-message', text: `Saw ${team.workspaceId}` },
  });
  expect(dashboardResult).toMatchObject({
    workspace: { id: team.workspaceId },
    recentThreads: expect.arrayContaining([
      expect.objectContaining({ id: own.threadId, name: 'Mine' }),
      expect.objectContaining({ id: shared.threadId, name: 'Ours' }),
    ]),
  });
  expect(offered).toEqual(expect.arrayContaining(['workspace_dashboard', 'memory_ask']));
  // The Assistant itself runs nothing on a machine.
  expect(offered.filter((name) => /shell/.test(name))).toEqual([]);

  // Calling an unoffered Tool is refused before execution.
  provider.answer = () => ({ toolCalls: [{ name: 'shell_exec', arguments: {} }] });
  expect(ok(await submit({ input: 'Run a shell command.' }))).toMatchObject({
    outcome: 'refused',
    turn: { status: 'failed' },
  });
});

it('offers the Assistant in the private conversation, and no new shared one', async () => {
  const { workspaceId, owner, member } = team;
  const targets = async (input: object) =>
    ok(await core.call('conversation.targets', { workspaceId, ...input }, owner.session));
  const { targets: inPrivate, defaultTargetRef } = await targets({ threadId: own.threadId });
  expect(defaultTargetRef).toBe(targetRef);
  expect(inPrivate[0]).toMatchObject({ targetRef, availability: 'available' });
  const inShared = await targets({ threadId: shared.threadId });
  expect(inShared.targets[0]).toMatchObject({ targetRef, availability: 'unavailable' });

  for (const [input, code] of [
    [{ ...shared, input: 'Hello' }, 'target_unavailable'],
    [{ input: 'Hello', targetRef: 'warm-worker:unknown:' }, 'target_missing'],
    [{ input: 'Hello', logicalModelId: 'unknown' }, 'model_not_allowed'],
  ] as const)
    expect(await submit(input)).toMatchObject({ status: 409, body: { code } });
  expect(await submit({ input: 'Hello' }, randomUUID(), member)).toMatchObject({
    status: expect.toSatisfy((status: number) => status === 403 || status === 404),
  });
});

it('explains why new-task-worker is unavailable when neither Workspace nor server sets a default Agent', async () => {
  const noDefault = await seedTeam();
  const isolated = await startCore({ dataRoot: noDefault.dataRoot, mode: 'server' });
  const serverCurrent = await readStandingConfig(
    isolated,
    noDefault.administrator.session,
    SERVER_RUNTIME_KEY
  );
  const defaults = { ...(serverCurrent.document?.defaults ?? {}) };
  delete defaults.defaultAgentId;
  await applyStandingConfig(
    isolated,
    noDefault.administrator.session,
    SERVER_RUNTIME_KEY,
    { ...serverCurrent.document, defaults },
    serverCurrent,
    'Clear the Server default Worker Agent.'
  );
  const workspaceKey = {
    scopeKind: 'workspace' as const,
    ownerId: noDefault.workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const workspaceCurrent = await readStandingConfig(
    isolated,
    noDefault.administrator.session,
    workspaceKey
  );
  await applyStandingConfig(
    isolated,
    noDefault.administrator.session,
    workspaceKey,
    { ...workspaceCurrent.document, defaultAgentId: null },
    workspaceCurrent,
    'Clear the Workspace default Worker Agent.'
  );
  const catalog = ok(
    await isolated.call(
      'conversation.targets',
      { workspaceId: noDefault.workspaceId },
      noDefault.owner.session
    )
  );
  const newTask = catalog.targets.find(
    (target: { kind: string }) => target.kind === 'new-task-worker'
  );
  expect(newTask).toMatchObject({
    targetRef: 'new-task-worker',
    availability: 'unavailable',
    logicalModels: [],
    defaultLogicalModelId: null,
    unavailableReason: expect.stringContaining('No default Worker is set.'),
  });
  expect(newTask.unavailableReason).toContain('workspace.defaultAgentId');
  expect(newTask.unavailableReason).toContain('defaults.defaultAgentId');
  const privateThread = ok(
    await isolated.call(
      'thread.create',
      { workspaceId: noDefault.workspaceId, name: 'Mine' },
      noDefault.owner.session
    )
  );
  expect(
    await isolated.call(
      'conversation.submit',
      {
        workspaceId: noDefault.workspaceId,
        threadId: privateThread.id,
        input: 'Hello',
        targetRef: 'new-task-worker',
      },
      noDefault.owner.session
    )
  ).toMatchObject({ status: 409, body: { code: 'target_unavailable' } });
});

it('settles a recorded message with outcome refused when the model provider answers HTTP 400, and replays that exact answer', async () => {
  const upstreamSecret = 'private-http-400-upstream-detail-8812';
  provider.answer = () => ({ status: 400, message: upstreamSecret });
  const requestId = randomUUID();
  const prompt = 'Summarize after a bad request from the provider.';
  const first = await submit({ input: prompt }, requestId);
  expect(first.status, first.raw).toBe(200);
  expect(first.raw).not.toContain(upstreamSecret);
  expect(first.body).toMatchObject({
    outcome: 'refused',
    originatingWorkspaceId: own.workspaceId,
    originatingThreadId: own.threadId,
    receivingWorkspaceId: own.workspaceId,
    receivingThreadId: own.threadId,
    targetRef,
    turn: {
      status: 'failed',
      agentId: 'quick-chat',
      error: {
        code: expect.any(String),
        message: expect.any(String),
        presentation: { summary: expect.any(String) },
      },
    },
    item: { type: 'status', level: 'warning' },
  });
  expect(first.body.turn.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'user-message', text: prompt }),
      expect.objectContaining({ id: first.body.item.id, type: 'status', level: 'warning' }),
    ])
  );
  expect(first.body.explanation).toBe(first.body.turn.error.message);

  // Repeating the same requestId returns the exact settled response without calling the provider again.
  const asked = provider.requests.length;
  provider.answer = () => ({ text: 'Should never be called on replay.' });
  const replay = await submit({ input: prompt }, requestId);
  expect(replay.status, replay.raw).toBe(200);
  expect(replay.body).toEqual(first.body);
  expect(provider.requests).toHaveLength(asked);

  // A changed message with the same requestId is still refused as an idempotency conflict.
  expect(await submit({ input: 'Different prompt on failed requestId.' }, requestId)).toMatchObject(
    {
      status: 409,
      body: { code: 'idempotency_key_conflict' },
    }
  );

  // A new request in the same Thread succeeds normally without altering the failed Turn.
  provider.answer = () => ({ text: 'Recovered answer.' });
  const next = await submit({ input: 'Follow-up after HTTP 400.' });
  expect(next.status, next.raw).toBe(200);
  expect(next.body).toMatchObject({
    outcome: 'answered',
    turn: { status: 'completed' },
    item: { type: 'assistant-message', text: 'Recovered answer.' },
  });
  expect(
    ok(await core.call('turn.read', { ...own, turnId: first.body.turn.id }, team.owner.session))
  ).toMatchObject({
    id: first.body.turn.id,
    status: 'failed',
    error: { code: first.body.turn.error.code, message: first.body.turn.error.message },
  });
});
