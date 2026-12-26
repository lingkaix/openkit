// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, joinWorkspace, ok, startCore } from '../test-support/core-process.js';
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
      expect(submission.status).toBe(502);
      expect(submission.body.message).toBe(reason);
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
