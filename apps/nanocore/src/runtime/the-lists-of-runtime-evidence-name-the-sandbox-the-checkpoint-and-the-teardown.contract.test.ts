// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * After a Worker Turn, evidence.runtime-list and evidence.bundle-list name what was placed in the
 * Sandbox, the checkpoint of the Turn, and the teardown when the Host has proved the Sandbox gone.
 * A Sandbox that is still held has no teardown. The checkpoint is not the request the Worker got.
 */

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Sandboxes an operator still has to clean. */
const openSandboxes = async (core: Core) => {
  const { items } = ok(
    await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
  );
  return items.filter((item: { readonly source?: string }) => item.source === 'sandbox-runtime');
};

const listsOf = async (core: Core, turnId: string) => {
  const { workspaceId, owner } = seed.team;
  const read = async (operation: string, list: string) =>
    ok(await core.call(operation, { workspaceId }, owner.session))[list].filter(
      (record: { readonly turnId: string }) => record.turnId === turnId
    );
  return {
    runtime: await read('evidence.runtime-list', 'runtimeEvidence'),
    bundles: await read('evidence.bundle-list', 'evidenceBundles'),
  };
};

it('lists the Sandbox, the checkpoint and the teardown of an ordinary Worker Turn', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const words = 'Name the sandbox of this Turn.';
  host.worker = async (turn) => {
    await turn.start();
    turn.say(words);
    accepted(await turn.finish());
  };
  const task = await startTask(core, workspaceId, owner, undefined, words);
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  const { contextPackageDigest } = ok(
    await core.call(
      'turn.read',
      { workspaceId, threadId: task.threadId, turnId: task.turnId },
      owner.session
    )
  );
  expect(contextPackageDigest).toMatch(/^ctxpkg_sha256_[a-f0-9]{64}$/);

  const { runtime, bundles } = await listsOf(core, task.turnId);
  expect(runtime.map((record: { readonly phase: string }) => record.phase)).toEqual(
    expect.arrayContaining(['transcript-collection', 'sandbox-create', 'checkpoint', 'teardown'])
  );
  expect(bundles.map((bundle: { readonly sourceKind: string }) => bundle.sourceKind)).toEqual(
    expect.arrayContaining([
      'worker-transcript',
      'worker-sandbox-input',
      'worker-checkpoint',
      'worker-teardown',
    ])
  );
  expect(runtime).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        phase: 'sandbox-create',
        outcome: 'succeeded',
        summary: 'The Context Package this Worker started with.',
        sandboxSummary: 'The Context Package this Worker started with.',
        contentDigests: expect.arrayContaining([contextPackageDigest]),
      }),
      expect.objectContaining({
        phase: 'checkpoint',
        outcome: 'succeeded',
        stopReason: 'completed',
        summary: 'The checkpoint of this Worker Turn.',
      }),
      expect.objectContaining({
        phase: 'teardown',
        outcome: 'succeeded',
        controlSummary: 'The Host proved that this Sandbox is gone.',
      }),
    ])
  );
  expect(JSON.stringify({ runtime, bundles })).not.toContain(words);
  expect(JSON.stringify({ runtime, bundles })).not.toMatch(/\/(?:home|tmp|openkit|var|usr)\//);

  await host.disconnect();
  await core.stop();
}, 120_000);

it('does not list a teardown while the Sandbox is still held for its files', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
  host.worker = async (turn) => {
    await turn.start();
    turn.say('The files stay with the Worker.');
    accepted(await turn.finish());
  };
  const task = await startTask(
    core,
    workspaceId,
    owner,
    undefined,
    'The Host does not send the files.'
  );
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: { code: 'workspace_collection_failed' },
  });
  expect(await openSandboxes(core)).toHaveLength(1);

  const { runtime, bundles } = await listsOf(core, task.turnId);
  const phases = runtime.map((record: { readonly phase: string }) => record.phase);
  expect(phases).toEqual(
    expect.arrayContaining(['transcript-collection', 'sandbox-create', 'checkpoint'])
  );
  expect(phases).not.toContain('teardown');
  expect(bundles.map((bundle: { readonly sourceKind: string }) => bundle.sourceKind)).not.toContain(
    'worker-teardown'
  );
  expect(
    runtime.find((record: { readonly phase: string }) => record.phase === 'teardown')
  ).toBeUndefined();
  expect(
    runtime.find((record: { readonly phase: string }) => record.phase === 'checkpoint')
  ).toMatchObject({ outcome: 'failed', stopReason: 'error' });

  await host.disconnect();
  await core.kill();
}, 120_000);

it('lists the teardown of a Sandbox that was held for its files until the Workspace was archived', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
  host.worker = async (turn) => {
    await turn.start();
    turn.say('The files stay with the Worker.');
    accepted(await turn.finish());
  };
  const task = await startTask(core, workspaceId, owner, undefined, 'The Host keeps the files.');
  expect((await endOfTask(core, host, task, owner)).status).toBe('failed');
  expect(await openSandboxes(core)).toHaveLength(1);

  const archive = (input: object = {}) =>
    core.call('workspace.archive', { workspaceId, ...input }, owner.session);
  const asked = await archive();
  if (asked.body.code === 'cascade_confirmation_required')
    await archive({ confirmCascadeDigest: asked.body.details.confirmationDigest });
  await expect
    .poll(
      async () =>
        ok(await core.call('workspace.list', {}, owner.session)).items.find(
          ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
        )?.workspace.status,
      { timeout: 20_000 }
    )
    .toBe('archived');
  expect(await openSandboxes(core)).toHaveLength(0);

  ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
  await expect
    .poll(
      async () =>
        (await listsOf(core, task.turnId)).runtime.map(
          (record: { readonly phase: string }) => record.phase
        ),
      { timeout: 10_000 }
    )
    .toContain('teardown');

  await host.disconnect();
  await core.stop();
}, 120_000);

it('lists the package of a Worker that did not start, and why the Turn stopped', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.answer = (command) =>
    command.operation === 'session.open'
      ? { body: { reasonCode: 'dependency_failed' }, disposition: 'refused' }
      : undefined;
  const task = await startTask(core, workspaceId, owner, undefined, 'This Worker does not start.');
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: { code: 'harness_session_open_failed' },
  });

  const { runtime } = await listsOf(core, task.turnId);
  const ofPhase = (phase: string) =>
    runtime.filter((record: { readonly phase: string }) => record.phase === phase);
  expect(ofPhase('transcript-collection')).toHaveLength(0);
  expect(ofPhase('sandbox-create')).toEqual([
    expect.objectContaining({
      phase: 'sandbox-create',
      outcome: 'succeeded',
      summary: 'An input was placed in the Sandbox. Nothing shows that the Worker started with it.',
    }),
  ]);
  expect(ofPhase('checkpoint')).toEqual([
    expect.objectContaining({
      phase: 'checkpoint',
      outcome: 'failed',
      stopReason: 'error',
      summary: 'The checkpoint of this Worker Turn.',
    }),
  ]);
  expect(ofPhase('teardown')).toHaveLength(1);

  await host.disconnect();
  await core.stop();
}, 120_000);
