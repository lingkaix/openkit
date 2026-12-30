// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  readStandingConfig,
  reviewStandingRemoval,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CANCELLED,
  endOfTask,
  eventually,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerScript,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

/*
 * A Worker that ends without success after its last model call failed because the model route
 * cannot do what was asked leaves a Turn that says this reason with the fixed advice, so that a
 * person does not repeat the same failure. The anchors are in docs/core/runtime-model.md
 * (Turn Closeout And Sandbox Release). The text never carries request or provider detail.
 */

const PROVIDER_DETAIL = 'unsupported_parameter: reasoning effort xhigh-detail-9917';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider(() => ({ text: 'unused' }));
  seed = await seedWorkers(provider);
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function failedAfterInfer(host: { worker: WorkerScript }): void {
  host.worker = async (turn) => {
    await turn.start();
    await turn.infer('Do the work.').catch(() => undefined);
    await turn.finish({ status: 'failed', stopReason: 'model_error' });
  };
}

it('the end of a Turn names the unsupported feature, and never the provider text, also after a crash', async () => {
  provider.answer = () => ({ status: 400, message: PROVIDER_DETAIL });
  const { core, host } = await openWorkers(seed);
  failedAfterInfer(host);
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner);
  await workerTurn(host, task);
  const { status, error } = await endOfTask(core, host, task, owner);
  expect(status).toBe('failed');
  expect(error?.code).toBe('unsupported_gateway_feature');
  expect(error?.message).toContain('compatible model route');
  expect(error?.message).not.toContain('9917');
  expect(error?.message).not.toContain('unsupported_parameter');

  await host.disconnect();
  await core.kill();
  const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  const { threadId, turnId } = task;
  const read = ok(await later.call('turn.read', { workspaceId, threadId, turnId }, owner.session));
  expect(read).toMatchObject({ status, error });
  const timeline = await later.call('thread.timeline', { workspaceId, threadId }, owner.session);
  expect(ok(timeline)).toBeDefined();
  expect(timeline.raw).toContain('compatible model route');
  await later.stop();
}, 120_000);

it('the end of a Turn after another provider failure keeps its ordinary reason', async () => {
  provider.answer = () => ({ status: 500, message: 'internal provider error' });
  const { core, host } = await openWorkers(seed);
  failedAfterInfer(host);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end.error?.code).not.toBe('unsupported_gateway_feature');
}, 120_000);

it('the end of a Turn after a successful model call keeps its ordinary reason', async () => {
  provider.answer = () => ({ text: 'ordinary answer' });
  const { core, host } = await openWorkers(seed);
  failedAfterInfer(host);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end).toMatchObject({ status: 'failed' });
  expect(end.error?.code).toBe('worker_turn_failed');
}, 120_000);

it('the end of a Turn after the answer broke off keeps its ordinary reason', async () => {
  provider.answer = () => ({ text: 'a partial answer', drop: true });
  const { core, host } = await openWorkers(seed);
  failedAfterInfer(host);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end).toMatchObject({ status: 'failed' });
  expect(end.error?.code).not.toBe('unsupported_gateway_feature');
}, 120_000);

it('an accepted stop of the person stays interrupted when the last model call was unsupported', async () => {
  provider.answer = () => ({ status: 400, message: PROVIDER_DETAIL });
  const { core, host } = await openWorkers(seed);
  let release!: () => void;
  let inferred!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const inferenceDone = new Promise<void>((resolve) => (inferred = resolve));
  host.worker = async (turn) => {
    await turn.start();
    await turn.infer('Do the work.').catch(() => undefined);
    inferred();
    await gate;
    await turn.finish(CANCELLED);
  };
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  await inferenceDone;
  ok(await core.call('turn.interrupt', { ...task }, seed.team.owner.session));
  await eventually(
    'the interrupt command',
    async () => host.commands.some(({ operation }) => operation === 'turn.interrupt') || undefined,
    host
  );
  release();
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end).toMatchObject({ status: 'interrupted' });
  expect(end.error?.code).toBe('turn_interrupted');
}, 120_000);

// A-MED-19 and A-MED-20. Both readers get the same reason without private Provider text.
it.each([
  [
    429,
    'The model provider refused the request because of too many requests. Try again later or choose another model.',
  ],
  [
    404,
    'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
  ],
] as const)(
  'a Worker and the Assistant explain HTTP %i to the administrator and a member',
  async (status, reason) => {
    provider.answer = () => ({ status, message: 'private-provider-detail-523' });
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator, member } = seed.team;
    await joinWorkspace(core, workspaceId, owner, administrator);
    failedAfterInfer(host);
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await endOfTask(core, host, task, owner);
    for (const person of [administrator, member]) {
      const { id: threadId } = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Talk', visibility: 'private' },
          person.session
        )
      );
      const submission = await core.call(
        'conversation.submit',
        { workspaceId, threadId, targetRef: 'internal-role:assistant', input: 'Say hello.' },
        person.session
      );
      expect(ok(submission)).toMatchObject({
        outcome: 'refused',
        explanation: reason,
        turn: {
          status: 'failed',
          error: { message: reason, presentation: { summary: reason } },
        },
        item: { type: 'status', level: 'warning', summary: reason },
      });
      expect(submission.raw).not.toContain('private-provider-detail-523');
      const { runs } = ok(
        await core.call('thread.timeline', { workspaceId, threadId, view: 'runs' }, person.session)
      );
      expect(runs).toHaveLength(1);
      for (const input of [task, { workspaceId, threadId, turnId: runs[0].id }]) {
        const read = await core.call('turn.read', { ...input }, person.session);
        expect(ok(read)).toMatchObject({
          status: 'failed',
          error: { message: reason, presentation: { summary: reason } },
        });
        expect(read.raw).not.toContain('private-provider-detail-523');
      }
    }
  },
  120_000
);

// A-MED-19 and A-MED-20. A provider failure and a bad answer do not require another route.
it.each([
  {
    reason: 'temporary failure',
    answer: { status: 503, message: PROVIDER_DETAIL },
    code: 'gateway_provider_unavailable',
    message:
      'The model provider could not complete the request. Try again later or choose another model.',
  },
  {
    reason: 'call to an undeclared tool',
    answer: { toolCalls: [{ name: 'undeclared_9917', arguments: {} }] },
    code: 'gateway_invalid_model_output',
    message:
      'The model returned an answer that OpenKit could not use. Starting the Task again may help.',
  },
])(
  'a Worker explains a $reason without exposing the answer',
  async ({ answer, code, message }) => {
    provider.answer = () => answer;
    const before = provider.requests.length;
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner } = seed.team;
    let wire = '';
    host.worker = async (turn) => {
      await turn.start();
      wire = (await turn.infer('Do the work.')).text;
      await turn.finish({ status: 'failed', stopReason: 'model_error' });
    };
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    const end = await endOfTask(core, host, task, owner);
    expect(end).toMatchObject({
      status: 'failed',
      error: { code, message, presentation: { summary: message } },
    });
    expect(wire).not.toContain('9917');
    expect(wire).not.toContain('unsupported_gateway_feature');
    if ('toolCalls' in answer) {
      expect(provider.requests.length - before).toBe(1);
      expect(wire).not.toContain('tool_calls');
      expect(wire).toContain('provider_error');
      expect(core.output().includes('"check":"pi-ai Chat undeclared provider tool output"')).toBe(
        true
      );
    } else {
      expect(core.output().includes('"httpStatus":503')).toBe(true);
    }
  },
  120_000
);

const STAND_IN_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'provider',
  instanceId: 'provider_stand_in',
};
const BACKUP_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'provider',
  instanceId: 'provider_backup',
};
const GATEWAY_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'gateway',
  instanceId: 'default',
};

async function removeStandInProvider(core: Core, admin: Caller): Promise<void> {
  const prior = await readStandingConfig(core, admin, STAND_IN_KEY);
  const requestId = randomUUID();
  ok(
    await core.call(
      'config.apply',
      {
        requestId,
        key: STAND_IN_KEY,
        expectedReadSet: await reviewStandingRemoval(core, admin, STAND_IN_KEY, prior),
        text: null,
        remove: true,
        reason: 'Remove stand-in model provider.',
      },
      admin,
      requestId
    )
  );
}

it('a running Worker loses its provider between two calls and the reason survives restart', async () => {
  provider.answer = () => ({ text: 'First answer.' });
  const { core, host } = await openWorkers(seed);
  const { workspaceId, owner, administrator } = seed.team;
  const before = provider.requests.length;
  host.worker = async (turn) => {
    await turn.start();
    expect((await turn.infer('First question.')).text).toContain('First answer.');
    await removeStandInProvider(core, administrator.session);
    expect((await turn.infer('Second question.')).status).toBe(503);
    await turn.finish({ status: 'failed', stopReason: 'model_error' });
  };
  const task = await startTask(core, workspaceId, owner);
  await workerTurn(host, task);
  const end = await endOfTask(core, host, task, owner);
  expect(provider.requests.length - before).toBe(1);
  const message =
    'This model no longer has a usable provider. Choose another model, or ask an administrator to check Models and providers.';
  expect(core.output().includes('"check":"no_usable_provider"')).toBe(true);
  const expected = { status: 'failed', error: { message, presentation: { summary: message } } };
  expect(end).toMatchObject(expected);
  await host.disconnect();
  await core.kill();
  const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  expect(ok(await later.call('turn.read', { ...task }, owner.session))).toMatchObject(expected);
  await later.stop();
}, 120_000);

it.each([
  {
    outcome: 'a valid answer',
    answer: { text: 'Do not release this answer.' },
    diagnostic: '"check":"no_usable_provider"',
    message:
      'This model no longer has a usable provider. Choose another model, or ask an administrator to check Models and providers.',
  },
  {
    outcome: 'a provider refusal',
    answer: { status: 401, message: 'invalid_api_key' },
    diagnostic: '"httpStatus":401',
    message:
      'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
  },
  {
    outcome: 'a broken tool call',
    answer: { toolCalls: [{ name: 'undeclared_9917', arguments: {} }] },
    diagnostic: '"check":"pi-ai Chat undeclared provider tool output"',
    message:
      'The model returned an answer that OpenKit could not use. Starting the Task again may help.',
  },
])(
  'a running Worker loses its provider while $outcome is in flight',
  async ({ answer, message, diagnostic }) => {
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;
    const before = provider.requests.length;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    provider.answer = async () => {
      entered.resolve();
      await release.promise;
      return answer;
    };
    failedAfterInfer(host);
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    try {
      await entered.promise;
      await removeStandInProvider(core, administrator.session);
    } finally {
      release.resolve();
    }
    const end = await endOfTask(core, host, task, owner);
    expect(provider.requests.length - before).toBe(1);
    expect(end).toMatchObject({ status: 'failed', error: { message } });
    expect(core.output().includes(diagnostic)).toBe(true);
  },
  120_000
);

it.each([
  'retry wait',
  'stream with another provider',
  'stream with reduced context',
  'stream still open after context reduction',
])(
  'the selected provider becomes unusable during a %s',
  async (when) => {
    const streaming = when !== 'retry wait';
    const pending = when === 'stream still open after context reduction';
    const reducedContext = pending || when === 'stream with reduced context';
    const backup = when === 'stream with another provider';
    const { core, host } = await openWorkers(seed);
    const { workspaceId, owner, administrator } = seed.team;
    if (streaming) {
      const priorProfile = await readStandingConfig(core, administrator.session, STAND_IN_KEY);
      const profile = structuredClone(priorProfile.document);
      if (reducedContext) {
        // A Worker pins limits only when the provider declares complete model parameters.
        const metadata = profile.modelMetadata['stand-in-model'];
        metadata.limit.output = 8192;
        metadata.modalities = { input: ['text'], output: ['text'] };
        await applyStandingConfig(
          core,
          administrator.session,
          STAND_IN_KEY,
          profile,
          priorProfile,
          'Declare complete stand-in model parameters.'
        );
      } else {
        const backupPrior = await readStandingConfig(core, administrator.session, BACKUP_KEY);
        await applyStandingConfig(
          core,
          administrator.session,
          BACKUP_KEY,
          { ...profile, id: 'provider_backup' },
          backupPrior,
          'Publish backup model provider.'
        );
        const gatewayPrior = await readStandingConfig(core, administrator.session, GATEWAY_KEY);
        const gateway = structuredClone(gatewayPrior.document);
        const model = gateway.logicalModels.find(({ id }: { id: string }) => id === 'core');
        model.routing = { strategy: 'order' };
        model.routes.push({
          ...model.routes[0],
          id: 'backup',
          providerProfileId: 'provider_backup',
        });
        await applyStandingConfig(
          core,
          administrator.session,
          GATEWAY_KEY,
          gateway,
          gatewayPrior,
          'Add backup route to core model.'
        );
      }
    }
    const before = provider.requests.length;
    provider.answer = streaming
      ? () => ({ text: 'Started.', hold: true })
      : () => ({ status: 429, message: 'rate_limit_exceeded: temporary limit' });
    // Hold the first chunk until config apply, then keep the native source open until Core cancels it.
    const firstChunk = pending ? Promise.withResolvers<void>() : undefined;
    if (firstChunk) {
      provider.answer = async () => {
        await firstChunk.promise;
        return { text: 'Started.', hold: true as const };
      };
    }
    failedAfterInfer(host);
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    try {
      await eventually(
        when,
        async () =>
          (streaming && !pending ? provider.waiting() : provider.requests.length - before) ||
          undefined,
        host
      );
      if (reducedContext) {
        const coreRoute = turn.package.llm.routes.find(
          ({ model }: { model: string }) => model === 'core'
        );
        expect(coreRoute.modelParameters?.contextWindow).toBe(200_000);
        const priorProfile = await readStandingConfig(core, administrator.session, STAND_IN_KEY);
        const profile = structuredClone(priorProfile.document);
        const limit = profile.modelMetadata['stand-in-model'].limit;
        expect(limit.context).toBe(200_000);
        limit.context = 190_000;
        await applyStandingConfig(
          core,
          administrator.session,
          STAND_IN_KEY,
          profile,
          priorProfile,
          'Reduce stand-in model context window.'
        );
      } else {
        await removeStandInProvider(core, administrator.session);
      }
    } finally {
      if (firstChunk) firstChunk.resolve();
      else provider.settle('complete');
    }
    const end = await endOfTask(core, host, task, owner);
    expect(provider.requests.length - before).toBe(1);
    expect(end).toMatchObject({
      status: 'failed',
      error: {
        message: backup
          ? 'The model provider could not complete the request. Try again later or choose another model.'
          : 'This model no longer has a usable provider. Choose another model, or ask an administrator to check Models and providers.',
      },
    });
    if (pending) {
      expect(core.output().includes('"code":"worker_raw_output_stopped"')).toBe(false);
    }
    const check = backup ? 'provider_profile' : 'no_usable_provider';
    expect(core.output().includes(`"check":"${check}"`)).toBe(true);
  },
  120_000
);
