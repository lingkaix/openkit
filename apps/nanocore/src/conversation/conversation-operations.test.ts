// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { formatSubscriptionInstanceId } from '@openkit/config-schema';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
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
import { placeVaultKey } from '../test-support/stored-credentials.js';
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
  expect(inPrivate[0]).toMatchObject({
    targetRef,
    availability: 'available',
    unavailableCode: null,
  });
  const inShared = await targets({ threadId: shared.threadId });
  expect(inShared.targets[0]).toMatchObject({
    targetRef,
    availability: 'unavailable',
    unavailableCode: null,
  });

  const missingTarget = await submit({ input: 'Hello', targetRef: 'warm-worker:unknown:' });
  const disallowedModel = await submit({ input: 'Hello', logicalModelId: 'unknown' });
  expect(missingTarget).toMatchObject({ status: 409, body: { code: 'target_missing' } });
  expect(disallowedModel).toMatchObject({ status: 409, body: { code: 'model_not_allowed' } });
  expect(missingTarget.body.message).toMatch(/choose another recipient/i);
  expect(disallowedModel.body.message).toMatch(/choose another model/i);
  expect(missingTarget.body.message).not.toBe(disallowedModel.body.message);
  expect(await submit({ ...shared, input: 'Hello' })).toMatchObject({
    status: 409,
    body: { code: 'target_unavailable' },
  });
  expect(await submit({ input: 'Hello' }, randomUUID(), member)).toMatchObject({
    status: expect.toSatisfy((status: number) => status === 403 || status === 404),
  });
});

it('finds an earlier Assistant reply while agent work is paused and refuses a new send with 409 without storing it', async () => {
  provider.answer = () => ({ text: 'Before the pause.' });
  const storedRequestId = randomUUID();
  const first = ok(await submit({ input: 'Remember this reply.' }, storedRequestId));
  expect(first).toMatchObject({
    outcome: 'answered',
    item: { type: 'assistant-message', text: 'Before the pause.' },
  });

  await pauseAgentWork(core, team.administrator, true);
  try {
    const asked = provider.requests.length;
    // A repeat of an already-stored message returns the original answer even while paused.
    const repeat = await submit({ input: 'Remember this reply.' }, storedRequestId);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual(first);
    expect(provider.requests).toHaveLength(asked);

    // An unauthorized caller still gets access denial rather than a pause refusal.
    expect(
      await submit({ input: 'From another member.' }, randomUUID(), team.member)
    ).toMatchObject({
      status: expect.toSatisfy((status: number) => status === 403 || status === 404),
    });

    // A new send (or a check for a delayed first send that never arrived) is refused with 409 and stores nothing.
    const delayedRequestId = randomUUID();
    const pausedRefusal = await submit({ input: 'Delayed first message.' }, delayedRequestId);
    expect(pausedRefusal).toMatchObject({
      status: 409,
      body: { code: 'agent_work_paused' },
    });
    expect(pausedRefusal.body.message).toMatch(/paused/i);
    expect(provider.requests).toHaveLength(asked);

    // Once the pause ends, that same requestId succeeds as a first message because the 409 stored nothing.
    await pauseAgentWork(core, team.administrator, false);
    provider.answer = () => ({ text: 'Arrived after pause.' });
    const afterPause = await submit({ input: 'Delayed first message.' }, delayedRequestId);
    expect(afterPause).toMatchObject({
      status: 200,
      body: {
        outcome: 'answered',
        item: { type: 'assistant-message', text: 'Arrived after pause.' },
      },
    });
  } finally {
    await pauseAgentWork(core, team.administrator, false);
  }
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

it('tells the person to wait for an explicitly chosen temporarily away Worker model and keeps unknown or unpermitted models as model_not_allowed', async () => {
  const split = await seedTeam();
  await placeVaultKey(split.dataRoot);
  await arrangeConversationPolicy(split.dataRoot, split.administrator.userId);
  const isolated = await startCore({ dataRoot: split.dataRoot, mode: 'server' });
  const admin = split.administrator.session;
  const owner = split.owner.session;
  const { workspaceId } = split;

  // Create a local ready provider (modelA, modelC) and a subscription provider (modelB) that turns
  // transiently unavailable (`subscription_vault_unavailable`) when the Vault is locked.
  const localProviderKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'local-ready-a',
  };
  await applyStandingConfig(
    isolated,
    admin,
    localProviderKey,
    {
      schemaVersion: 2,
      id: 'local-ready-a',
      displayName: 'Local Ready A',
      kind: 'local',
      baseUrl: provider.baseUrl,
      models: ['local/model-a', 'local/model-c'],
      defaultModel: 'local/model-a',
      modelMetadata: {
        'local/model-a': {
          limit: { context: 64_000, output: 8_192 },
          modalities: { input: ['text'], output: ['text'] },
        },
        'local/model-c': {
          limit: { context: 64_000, output: 8_192 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
      credentialSource: { kind: 'none' },
    },
    await readStandingConfig(isolated, admin, localProviderKey),
    'Publish local ready provider.'
  );

  ok(
    await isolated.call(
      'provider-subscription.account-create',
      {
        expectedReadSet: (
          await readStandingConfig(isolated, admin, {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'subscription',
            instanceId: formatSubscriptionInstanceId('openai-codex', 'primary'),
          })
        ).readSet,
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
        displayName: 'Codex primary',
      },
      admin
    )
  );
  const subProviderKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'codex-sub-private-b',
  };
  await applyStandingConfig(
    isolated,
    admin,
    subProviderKey,
    {
      schemaVersion: 2,
      id: 'codex-sub-private-b',
      displayName: 'Codex Sub B',
      kind: 'oauth',
      vendor: 'openai-codex',
      models: ['gpt-5-codex'],
      modelMetadata: {
        'gpt-5-codex': {
          limit: { context: 128_000, output: 16_000 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
      credentialSource: {
        kind: 'subscription',
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      },
    },
    await readStandingConfig(isolated, admin, subProviderKey),
    'Publish subscription provider for modelB.'
  );

  const gatewayKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const gatewayCurrent = await readStandingConfig(isolated, admin, gatewayKey);
  const gatewayDoc = { ...(gatewayCurrent.document ?? {}) };
  delete gatewayDoc.titleLogicalModelId;
  await applyStandingConfig(
    isolated,
    admin,
    gatewayKey,
    {
      ...gatewayDoc,
      defaultLogicalModelId: 'modelA',
      logicalModels: [
        {
          id: 'modelA',
          displayName: 'Model A',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'ra', providerProfileId: 'local-ready-a', providerModel: 'local/model-a' },
          ],
        },
        {
          id: 'modelB',
          displayName: 'Model B',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'rb', providerProfileId: 'codex-sub-private-b', providerModel: 'gpt-5-codex' },
          ],
        },
        {
          id: 'modelC',
          displayName: 'Model C',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            { id: 'rc', providerProfileId: 'local-ready-a', providerModel: 'local/model-c' },
          ],
        },
      ],
    },
    gatewayCurrent,
    'Configure models A, B, and unpermitted C.'
  );

  const serverCurrent = await readStandingConfig(isolated, admin, SERVER_RUNTIME_KEY);
  const defaultAgentId = String(serverCurrent.document?.defaults?.defaultAgentId ?? 'agent_codex');
  const agentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: defaultAgentId,
  };
  const agentCurrent = await readStandingConfig(isolated, admin, agentKey);
  await applyStandingConfig(
    isolated,
    admin,
    agentKey,
    {
      ...agentCurrent.document,
      models: {
        preferredLogicalModelId: 'modelA',
        allowedLogicalModelIds: ['modelA', 'modelB'],
      },
    },
    agentCurrent,
    'Allow models A and B on the default Worker, preferring A.'
  );

  // Pin a second Worker preferring modelB (still allowing modelA and modelB) to test the converse.
  const altAgentKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'agent',
    instanceId: 'agent_alt_model_b',
  };
  await applyStandingConfig(
    isolated,
    admin,
    altAgentKey,
    {
      ...agentCurrent.document,
      id: 'agent_alt_model_b',
      displayName: 'Worker Preferring B',
      models: {
        preferredLogicalModelId: 'modelB',
        allowedLogicalModelIds: ['modelA', 'modelB'],
      },
    },
    await readStandingConfig(isolated, admin, altAgentKey),
    'Add Worker preferring modelB while allowing modelA.'
  );
  const workspaceKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const wsCurrent = await readStandingConfig(isolated, admin, workspaceKey);
  await applyStandingConfig(
    isolated,
    admin,
    workspaceKey,
    {
      ...wsCurrent.document,
      agents: [{ agentId: 'agent_alt_model_b' }],
    },
    wsCurrent,
    'Pin the alternate Worker in the Workspace.'
  );

  const sharedThread = ok(
    await isolated.call(
      'thread.create',
      { workspaceId, name: 'Shared Worker Thread', visibility: 'workspace' },
      owner
    )
  );

  // Lock the Vault so modelB reports subscription_vault_unavailable (transient -> model_away) while modelA stays ready.
  ok(await isolated.call('vault.lock', {}, admin));

  const catalog = ok(
    await isolated.call('conversation.targets', { workspaceId, threadId: sharedThread.id }, owner)
  );
  const newTask = catalog.targets.find(
    (entry: { targetRef: string }) => entry.targetRef === 'new-task-worker'
  );
  expect(newTask).toMatchObject({ availability: 'available' });
  expect(newTask.logicalModels.map((entry: { id: string }) => entry.id)).toEqual(['modelA']);

  const warmWorker = catalog.targets.find((entry: { targetRef: string }) =>
    entry.targetRef.startsWith('warm-worker:agent_alt_model_b:')
  );
  expect(warmWorker).toMatchObject({
    availability: 'unavailable',
    unavailableCode: 'model_away',
    logicalModels: [],
  });

  const threadsBefore = ok(await isolated.call('thread.list', { workspaceId }, owner)).items;

  // Submitting explicitly to modelB on new-task-worker tells the person to wait, with no private route details or new work.
  const awaySubmit = await isolated.call(
    'conversation.submit',
    {
      workspaceId,
      threadId: sharedThread.id,
      targetRef: 'new-task-worker',
      logicalModelId: 'modelB',
      input: 'Run with model B.',
    },
    owner
  );
  expect(awaySubmit).toMatchObject({ status: 409, body: { code: 'target_unavailable' } });
  expect(awaySubmit.body.message).toMatch(/wait a moment/i);
  expect(awaySubmit.body.message).not.toMatch(/choose another model/i);
  expect(awaySubmit.raw).not.toContain('codex-sub-private-b');
  expect(awaySubmit.raw).not.toContain('gpt-5-codex');

  // Submitting an unknown model or an unpermitted server model returns the same model_not_allowed refusal.
  const unknownSubmit = await isolated.call(
    'conversation.submit',
    {
      workspaceId,
      threadId: sharedThread.id,
      targetRef: 'new-task-worker',
      logicalModelId: 'unknown-model',
      input: 'Run with unknown.',
    },
    owner
  );
  const unpermittedSubmit = await isolated.call(
    'conversation.submit',
    {
      workspaceId,
      threadId: sharedThread.id,
      targetRef: 'new-task-worker',
      logicalModelId: 'modelC',
      input: 'Run with unpermitted C.',
    },
    owner
  );
  expect(unknownSubmit).toMatchObject({ status: 409, body: { code: 'model_not_allowed' } });
  expect(unpermittedSubmit).toMatchObject({ status: 409, body: { code: 'model_not_allowed' } });
  expect(unknownSubmit.body.message).toBe(unpermittedSubmit.body.message);
  expect(unknownSubmit.body.message).toMatch(/choose another model/i);
  expect(ok(await isolated.call('thread.list', { workspaceId }, owner)).items).toEqual(
    threadsBefore
  );

  // On the Worker whose default modelB is away: unknown still gets model_not_allowed, while ready explicit modelA is accepted.
  const warmUnknown = await isolated.call(
    'conversation.submit',
    {
      workspaceId,
      threadId: sharedThread.id,
      targetRef: warmWorker.targetRef,
      logicalModelId: 'unknown-model',
      input: 'Run with unknown on warm worker.',
    },
    owner
  );
  expect(warmUnknown).toMatchObject({ status: 409, body: { code: 'model_not_allowed' } });
  expect(ok(await isolated.call('thread.list', { workspaceId }, owner)).items).toEqual(
    threadsBefore
  );

  const warmReadyA = await isolated.call(
    'conversation.submit',
    {
      workspaceId,
      threadId: sharedThread.id,
      targetRef: warmWorker.targetRef,
      logicalModelId: 'modelA',
      input: 'Run with ready model A.',
    },
    owner
  );
  expect(warmReadyA.status, warmReadyA.raw).toBe(202);
  expect(warmReadyA.body).toMatchObject({ outcome: 'accepted' });
});
