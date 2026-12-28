// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  COMPLETED,
  completeTurn,
  configureNewHost,
  endOfTask,
  enrollHost,
  oneWorkerPerSandbox,
  openBeforeTheHost,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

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

// A-FLT-18, A-FLT-22, A-FLT-54. Core authenticates each connection and owns each claim.
// OutsideHost supplies simulated effects over the production HTTP/2 listener.
it('admits only configured Hosts and preserves ownership while a sibling is disconnected', async () => {
  seed.needHost();
  const { workspaceId, owner, administrator } = seed.team;
  const { core: initial, host: a } = await openBeforeTheHost(seed, oneWorkerPerSandbox);
  const { core: former, host: c } = await configureNewHost(initial, 'former-host');
  await enrollHost(former, administrator);
  const { core: single, host: b } = await configureNewHost(former, 'second-host');
  await enrollHost(single, administrator);
  a.moveTo(b);
  c.moveTo(b);
  await expect(a.connect()).rejects.toThrow('nanohost_transport_other_host_configured');

  const { dataRoot } = single;
  const path = join(dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.nanohost.additionalIdentityIds = ['stand-in-host'];
  await writeFile(path, JSON.stringify(config));
  const reload = ok(
    await single.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session)
  );
  expect(reload.plan.requiresRestart).toContainEqual(
    expect.objectContaining({ path: 'nanohost.additionalIdentityIds' })
  );
  await single.stop();

  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const core = await start();
  await expect(c.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  a.worker = async (turn) => {
    await turn.start();
    await held;
    turn.say('Done.');
    await turn.finish(COMPLETED);
  };
  const incompatible = a.secondConnection();
  incompatible.transportRevision = '0';
  await expect(incompatible.connect()).rejects.toThrow('nanohost_protocol_mismatch');
  await a.connect();
  const first = await startTask(core, workspaceId, owner);
  const replies = { a: 0, b: 0, aAbsent: 0, bAbsent: 0 };
  let priorBCollections = 0;
  try {
    await workerTurn(a, first);
    await b.connect();
    for (const hostId of ['stand-in-host', 'second-host']) {
      const view = ok(await core.call('nanohost.fence-read', { hostId }, administrator.session));
      expect(view).toMatchObject({ isConfigured: true, refusal: { code: 'nanohost_online' } });
      expect(
        await core.call(
          'nanohost.fence',
          { hostId, expectedRevision: view.expectedRevision, machineCannotRunAgain: true },
          administrator.session
        )
      ).toMatchObject({ status: 409, body: { code: 'nanohost_online' } });
    }
    const second = await startTask(core, workspaceId, owner);
    await workerTurn(b, second);
    expect((await readTask(core, first, owner)).status).toBe('running');
    expect((await endOfTask(core, b, second, owner)).status).toBe('completed');
    expect(a.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId]);
    expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([second.turnId]);
    priorBCollections = b.collections.length;
    for (const [peer, who] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      peer.beforeReport = async (event) => {
        if (event.kind !== 'transfer') return;
        replies[who]++;
        if ('result' in event && (event.result as { state?: string })?.state === 'absent') {
          replies[who === 'a' ? 'aAbsent' : 'bAbsent']++;
        }
      };
    }
  } finally {
    release();
  }
  const outcome = await endOfTask(core, a, first, owner);
  expect(
    outcome.status,
    JSON.stringify({ ...replies, siblingCollections: b.collections.length - priorBCollections })
  ).toBe('completed');
  expect(replies.a).toBeGreaterThan(0);
  expect(replies.b).toBe(0);
  expect(b.collections.length).toBe(priorBCollections);
  await a.disconnect();
  a.worker = completeTurn;
  const independent = await startTask(core, workspaceId, owner);
  expect((await endOfTask(core, b, independent, owner)).status).toBe('completed');
  await b.disconnect();
  await core.stop();

  const next = await start();
  await b.connect();
  b.answersImages = false;
  const pinned = await startTask(next, workspaceId, owner, first.threadId);
  await expect
    .poll(async () => (await readTask(next, pinned, owner)).startWait?.reason, { timeout: 30_000 })
    .toBe('no_host_connected');
  expect(b.openImages).toBe(0);
  expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([
    expect.any(String),
    independent.turnId,
  ]);
  b.answersImages = true;
  const workspace = ok(
    await next.call('workspace.create', { name: 'Other Workspace' }, owner.session)
  );
  const other = await startTask(next, workspace.id, owner);
  expect((await endOfTask(next, b, other, owner)).status).toBe('completed');
  expect((await readTask(next, pinned, owner)).startWait?.reason).toBe('no_host_connected');
  let aInspections = 0;
  let bInspections = 0;
  a.beforeReport = async ({ kind }) => {
    if (kind === 'storage') aInspections++;
  };
  b.beforeReport = async ({ kind }) => {
    if (kind === 'storage') bInspections++;
  };
  await a.connect();
  await workerTurn(a, pinned).catch(async (cause: unknown) => {
    const result = await readTask(next, pinned, owner);
    throw new Error(
      JSON.stringify({
        aInspections,
        bInspections,
        status: result.status,
        code: result.error?.code,
      }),
      { cause }
    );
  });
  expect(aInspections).toBeGreaterThan(0);
  expect(bInspections).toBe(0);
  expect((await endOfTask(next, a, pinned, owner)).status).toBe('completed');
  expect(a.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId, pinned.turnId]);
  await expect(c.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  expect(c.turns).toHaveLength(0);

  // With both online, the default Host's files stay on the default even after A reconnected.
  aInspections = 0;
  bInspections = 0;
  const onDefault = await startTask(next, workspaceId, owner, independent.threadId);
  await workerTurn(b, onDefault);
  expect((await endOfTask(next, b, onDefault, owner)).status).toBe('completed');
  expect(bInspections).toBeGreaterThan(0);
  expect(aInspections).toBe(0);

  expect(a.failure).toBeUndefined();
  expect(b.failure).toBeUndefined();
  const remove = { ...config, nanohost: { ...config.nanohost, additionalIdentityIds: [] } };
  await writeFile(path, JSON.stringify(remove));
  const apply = () =>
    next.call('runtime.reload', { mode: 'safe', dryRun: false }, administrator.session);
  expect(ok(await apply()).plan.requiresRestart).toContainEqual(
    expect.objectContaining({ path: 'nanohost.transport' })
  );
  await expect
    .poll(() => [a.failure !== undefined, b.failure !== undefined], { timeout: 10_000 })
    .toEqual([true, true]);
  await writeFile(path, JSON.stringify(config));
  expect(ok(await apply()).plan.requiresRestart).toContainEqual(
    expect.objectContaining({ path: 'nanohost.transport' })
  );
  for (const host of [a, b]) {
    await expect(host.secondConnection().connect()).rejects.toThrow(
      'nanohost_transport_other_host_configured'
    );
  }
}, 180_000);

// A-FLT-18, A-FLT-54. A configured name still needs a current credential for this Data Root.
it('checks deployment and revocation independently of startup membership', async () => {
  seed.needHost();
  const { administrator } = seed.team;
  const { core: initial, host: a } = await openBeforeTheHost(seed);
  const { core: single, host: b } = await configureNewHost(initial, 'default-host');
  await enrollHost(single, administrator);
  a.moveTo(b);
  const { dataRoot } = single;
  await single.stop();
  const path = join(dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.nanohost.additionalIdentityIds = ['stand-in-host'];
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const other = { ...config.nanohost, deploymentId: 'dep_00000000-0000-7000-8000-000000000001' };
  await writeFile(path, JSON.stringify({ ...config, nanohost: other }));
  const mismatched = await start();
  for (const peer of [a, b]) {
    await expect(peer.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  }
  await mismatched.stop();

  await writeFile(path, JSON.stringify(config));
  const core = await start();
  await b.connect();
  await a.connect();
  const items = ok(await core.call('credential.list', {}, administrator.session)).items;
  const credential = items.find(
    (item: { kind: string; record: { ownerNanoHostIdentityId?: string } }) =>
      item.kind === 'nanohost-transport' && item.record.ownerNanoHostIdentityId === 'stand-in-host'
  );
  expect(credential?.record.status).toBe('active');
  const reply = ok(
    await core.call(
      'credential.revoke',
      { kind: 'nanohost-transport', id: credential.id },
      administrator.session
    )
  );
  expect(reply.status).toBe('revoked');
  await expect(a.secondConnection().connect()).rejects.toThrow(
    'nanohost_transport_admission_unauthorized'
  );
  const target = ok(await core.call('nanohost.runtime-target', {}, administrator.session));
  expect(target.ready).toBe(true);
  await expect(b.secondConnection().connect()).rejects.toThrow('nanohost_transport_host_connected');
}, 120_000);

// A-FLT-41, A-FLT-47, A-FLT-57. Recover the accepted report on the original Host.
it('fills the other Host when the default is busy and recovers its answer after Core is lost', async () => {
  seed.needHost();
  const { administrator, workspaceId, owner } = seed.team;
  const { core: initial, host: a } = await openBeforeTheHost(seed, oneWorkerPerSandbox);
  const { core: single, host: b } = await configureNewHost(initial, 'recovery-default');
  await enrollHost(single, administrator);
  a.moveTo(b);
  const { dataRoot } = single;
  await single.stop();
  const path = join(dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.nanohost.additionalIdentityIds = ['stand-in-host'];
  await writeFile(path, JSON.stringify(config));
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const core = await start();

  const onB = Promise.withResolvers<void>();
  const onA = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  b.worker = async (turn) => {
    await turn.start();
    await onB.promise;
    turn.say('Work on the default Host.');
    await turn.finish();
  };
  a.worker = async (turn) => {
    await turn.start();
    await onA.promise;
    turn.say('Answer on the other Host.');
    await turn.finish();
  };
  const ordinary = a.exported;
  a.exported = async () => {
    a.exported = ordinary;
    await core.kill();
    lost.resolve();
    return null;
  };
  await b.connect();
  const first = await startTask(core, workspaceId, owner);
  await workerTurn(b, first);
  await a.connect();
  const second = await startTask(core, workspaceId, owner);
  try {
    await workerTurn(a, second);
    onB.resolve();
    expect((await endOfTask(core, b, first, owner)).status).toBe('completed');
  } finally {
    onB.resolve();
    onA.resolve();
  }
  await lost.promise;
  await Promise.all([a.disconnect(), b.disconnect()]);

  const next = await start();
  const collections = b.collections.length;
  let wrongReplies = 0;
  b.beforeReport = async ({ kind }) => {
    if (kind === 'transfer') wrongReplies++;
  };
  await b.connect();
  await a.connect();
  const recovered = await endOfTask(next, a, second, owner);
  expect(recovered.status).toBe('completed');
  expect(recovered.items).toContainEqual(
    expect.objectContaining({ type: 'assistant-message', text: 'Answer on the other Host.' })
  );
  expect(a.turns.map(({ lineage }) => lineage.turnId)).toEqual([second.turnId]);
  expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId]);
  expect(wrongReplies).toBe(0);
  expect(b.collections.length).toBe(collections);
}, 180_000);
