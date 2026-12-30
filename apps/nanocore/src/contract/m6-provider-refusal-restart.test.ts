// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

/*
 * Closed provider refusal causes (#900, A-MED-19, A-MED-20, 20261227-provider_refusal.md):
 * actual provider rate-limit, quota-exhausted, and general refusal responses store their closed
 * error code and safe presentation without leaking provider detail, and return the exact same
 * cause after a real Core process kill and restart.
 */

const CASES = [
  {
    name: 'rate limit (HTTP 429)',
    status: 429,
    providerBody: 'rate_limit_exceeded: private-rate-limit-detail-900',
    secret: 'private-rate-limit-detail-900',
    code: 'gateway_provider_rate_limited',
    presentationClass: 'system',
    summary:
      'The model provider refused the request because of too many requests. Try again later or choose another model.',
  },
  {
    name: 'quota exhaustion (HTTP 429 insufficient_quota)',
    status: 429,
    providerBody: 'insufficient_quota: private-quota-detail-900',
    secret: 'private-quota-detail-900',
    code: 'gateway_provider_quota_exhausted',
    presentationClass: 'needs-you',
    summary:
      'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
  },
  {
    name: 'provider refusal (HTTP 404)',
    status: 404,
    providerBody: 'model_not_found: private-refusal-detail-900',
    secret: 'private-refusal-detail-900',
    code: 'gateway_provider_refused',
    presentationClass: 'needs-you',
    summary:
      'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
  },
] as const;

let provider: ModelProvider;

beforeAll(async () => {
  provider = await startModelProvider(() => ({ text: 'unused' }));
}, 60_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('A-MED-19, A-MED-20 (#900): preserves closed provider refusal codes and safe presentation across real Core process restart', async () => {
  const team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  const { workspaceId, owner } = team;

  const recorded: Array<{
    readonly threadId: string;
    readonly turnId: string;
    readonly expected: (typeof CASES)[number];
  }> = [];

  for (const [index, testCase] of CASES.entries()) {
    provider.answer = () => ({ status: testCase.status, message: testCase.providerBody });
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: `Refusal ${testCase.name}`, visibility: 'private' },
        owner.session
      )
    );
    const submission = await core.call(
      'conversation.submit',
      { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'Say hello.' },
      owner.session
    );
    expect(ok(submission)).toMatchObject({
      outcome: 'refused',
      explanation: testCase.summary,
      turn: {
        status: 'failed',
        error: {
          code: testCase.code,
          message: testCase.summary,
          presentation: { class: testCase.presentationClass, summary: testCase.summary },
        },
      },
      item: { type: 'status', level: 'warning', summary: testCase.summary },
    });
    expect(submission.raw).not.toContain(testCase.secret);

    const { runs } = ok(
      await core.call('thread.timeline', { workspaceId, threadId, view: 'runs' }, owner.session)
    );
    expect(runs).toHaveLength(index + 1);
    const turnId = runs[index]!.id as string;
    const beforeRestart = await core.call(
      'turn.read',
      { workspaceId, threadId, turnId },
      owner.session
    );
    expect(ok(beforeRestart)).toMatchObject({
      status: 'failed',
      error: {
        code: testCase.code,
        message: testCase.summary,
        presentation: { class: testCase.presentationClass, summary: testCase.summary },
      },
    });
    expect(beforeRestart.raw).not.toContain(testCase.secret);
    recorded.push({ threadId, turnId, expected: testCase });
  }

  // Real Core process kill and cold restart must return identical closed codes and safe advice.
  await core.kill();
  const restarted = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  for (const { threadId, turnId, expected } of recorded) {
    const afterRestart = await restarted.call(
      'turn.read',
      { workspaceId, threadId, turnId },
      owner.session
    );
    expect(ok(afterRestart)).toMatchObject({
      status: 'failed',
      error: {
        code: expected.code,
        message: expected.summary,
        presentation: { class: expected.presentationClass, summary: expected.summary },
      },
    });
    expect(afterRestart.raw).not.toContain(expected.secret);
    const timeline = await restarted.call(
      'thread.timeline',
      { workspaceId, threadId, view: 'runs' },
      owner.session
    );
    const timelineRun = (ok(timeline).runs as Array<{ id: string }>).find(
      (run) => run.id === turnId
    );
    expect(timelineRun).toMatchObject({
      status: 'failed',
      error: {
        code: expected.code,
        message: expected.summary,
        presentation: { class: expected.presentationClass, summary: expected.summary },
      },
    });
    expect(timeline.raw).not.toContain(expected.secret);
  }
  await restarted.stop();
}, 120_000);

it('refuses an Assistant request without a usable model before storing a Turn', async () => {
  const { dataRoot, workspaceId, owner } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Before setup', visibility: 'private' },
      owner.session
    )
  );
  const reply = await core.call(
    'conversation.submit',
    { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'Say hello.' },
    owner.session
  );
  expect(reply.status).toBe(409);
  expect(reply.body.code).toBe('target_unavailable');
  expect(reply.body.message).toBe(
    'Model "core" has no usable provider now. An administrator can connect or check one in Models and providers.'
  );
  const timeline = await core.call(
    'thread.timeline',
    { workspaceId, threadId, view: 'runs' },
    owner.session
  );
  expect(ok(timeline).runs).toEqual([]);
  await core.stop();
}, 60_000);

it('A-PRT-105: replays the same failure after a restart without calling the provider again', async () => {
  const { dataRoot, workspaceId, owner, administrator } = await seedTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, administrator.session, provider);
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'One refusal', visibility: 'private' },
      owner.session
    )
  );
  const input = { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'Hello.' };
  const requestId = randomUUID();
  const before = provider.requests.length;
  provider.answer = () => ({ status: 404, message: CASES[2].providerBody });
  const first = await core.call('conversation.submit', input, owner.session, requestId);
  expect(ok(first)).toMatchObject({
    outcome: 'refused',
    explanation: CASES[2].summary,
    turn: {
      status: 'failed',
      error: {
        code: CASES[2].code,
        message: CASES[2].summary,
        presentation: { class: CASES[2].presentationClass, summary: CASES[2].summary },
      },
    },
    item: { type: 'status', level: 'warning', summary: CASES[2].summary },
  });
  expect(provider.requests.length).toBeGreaterThan(before);
  await core.kill();
  const calls = provider.requests.length;
  provider.answer = () => ({ text: 'A second answer would be wrong.' });
  const later = await startCore({ dataRoot, mode: 'server', identified: true });
  const replay = await later.call('conversation.submit', input, owner.session, requestId);
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual(first.body);
  expect(provider.requests).toHaveLength(calls);
  await later.stop();
}, 90_000);

it('keeps a successful answer free of the first route’s refusal', async () => {
  const { dataRoot, workspaceId, owner, administrator } = await seedTeam();
  const backup = await startModelProvider(() => ({ text: 'The second route answered.' }));
  try {
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await configureModelProvider(core, administrator.session, provider);
    const standInKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'provider_stand_in',
    };
    const backupKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'provider_backup',
    };
    const gatewayKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const standIn = await readStandingConfig(core, administrator.session, standInKey);
    const backupHead = await readStandingConfig(core, administrator.session, backupKey);
    await applyStandingConfig(
      core,
      administrator.session,
      backupKey,
      { ...standIn.document, id: 'provider_backup', baseUrl: backup.baseUrl },
      backupHead,
      'Add backup stand-in model provider.'
    );
    const currentGateway = await readStandingConfig(core, administrator.session, gatewayKey);
    const logicalModels = (
      currentGateway.document.logicalModels as Array<{
        id: string;
        routing?: unknown;
        routes: Array<{ id: string; providerProfileId: string; providerModel: string }>;
      }>
    ).map((model) =>
      model.routes[0]?.providerProfileId === 'provider_stand_in'
        ? {
            ...model,
            routing: { strategy: 'order' },
            routes: [
              ...model.routes,
              {
                ...model.routes[0],
                id: `${model.id}-backup`,
                providerProfileId: 'provider_backup',
              },
            ],
          }
        : model
    );
    await applyStandingConfig(
      core,
      administrator.session,
      gatewayKey,
      { ...currentGateway.document, logicalModels },
      currentGateway,
      'Add ordered backup route for fallback refusal test.'
    );
    provider.answer = () => ({ status: 404, message: CASES[2].providerBody });
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Fallback', visibility: 'private' },
        owner.session
      )
    );
    const before = provider.requests.length;
    const answer = await core.call(
      'conversation.submit',
      { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'Hello.' },
      owner.session
    );
    expect(provider.requests.length).toBeGreaterThan(before);
    expect(backup.requests.length).toBeGreaterThan(0);
    const { turn, item } = ok(answer);
    expect(item.text).toBe('The second route answered.');
    const stored = await core.call(
      'turn.read',
      { workspaceId, threadId, turnId: turn.id },
      owner.session
    );
    expect(ok(stored)).toMatchObject({ status: 'completed', error: null });
    expect(stored.raw).not.toContain(CASES[2].secret);
    await core.stop();
  } finally {
    await backup.close();
  }
}, 90_000);
