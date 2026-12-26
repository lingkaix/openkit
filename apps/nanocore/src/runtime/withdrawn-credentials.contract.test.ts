// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  readLiveFile,
  walkLiveTree,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  completeTurn,
  endOfTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
  type Withdrawal,
  WORKER_ARCHIVE,
  withdrawSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';

/*
 * Ordinary withdrawal stops no Worker and names every open holder that already received the value.
 * Emergency withdrawal (`vault.secret-emergency-revoke`) stops every Sandbox that has or may have
 * the value and reports `stoppedTurns` and `stillMayHave` honestly without claiming the value is
 * gone before each stop is proved. The anchors are A-VLT-13 and A-VLT-22 in docs/core/vault.md,
 * and A-SBX-46 in docs/core/sandbox.md.
 */

const PATIENCE = { timeout: 45_000, interval: 100 };
const STOPPED = {
  status: 'interrupted',
  error: { code: 'credential_withdrawn', message: expect.stringContaining('was withdrawn') },
};

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, 'value-of-the-stored-token-77d1');
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const withdraw = (core: Core, operation: Withdrawal): Promise<Reply> =>
  withdrawSecret(core, seed, secret, operation);
const openSandboxes = (core: Core) => countOpenSandboxes(core, seed);
const workerAtWork = () => workerWithSecretAtWork(seed, secret);

/** Whether Core stores these bytes anywhere under its Data Root. */
async function isStored(core: Core, bytes: Buffer): Promise<boolean> {
  for (const entry of await walkLiveTree(core.dataRoot))
    if (entry.kind === 'file' && (await readLiveFile(entry.path))?.includes(bytes)) return true;
  return false;
}

it('stops the Worker that has the credential before vault.secret-emergency-revoke reports no holders, and keeps its files', async () => {
  const { core, host, task } = await workerAtWork();
  const body = ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  expect(body).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
    providerRevocationUrl: 'https://github.com/settings/tokens',
    stoppedTurns: {
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    },
    stillMayHave: { turns: [], hiddenCount: 0, complete: true },
  });
  // The Worker is stopped at the moment of the answer, and not some time later.
  expect(await openSandboxes(core)).toBe(0);
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject(STOPPED);
  expect(await isStored(core, WORKER_ARCHIVE)).toBe(true);
  const events = ok(
    await core.call(
      'audit.workspace-list',
      { workspaceId: seed.team.workspaceId },
      seed.team.administrator.session
    )
  ).auditEvents as { action: string; outcome: string; summary: string }[];
  expect(events).toContainEqual(
    expect.objectContaining({
      action: 'vault.secret-emergency-revoke',
      outcome: 'succeeded',
    })
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      action: 'vault.holders-stopped',
      outcome: 'succeeded',
      summary: expect.stringContaining('1 stopped, 0 remaining'),
    })
  );
}, 120_000);

it.each<'vault.grant-revoke' | 'vault.secret-revoke'>([
  'vault.grant-revoke',
  'vault.secret-revoke',
])(
  'ordinary %s stops no Worker, names the holder, works without a connected Host, and blocks the next Worker',
  async (operation) => {
    const { core, host, task, complete } = await workerAtWork();
    await host.disconnect();
    const body = ok(await withdraw(core, operation));
    expect(body.status).toBe('revoked');
    expect(body.keptByTurns).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    if (operation === 'vault.secret-revoke') {
      expect(body.storedValueErased).toBe(true);
      expect(body.providerRevocationUrl).toBe('https://github.com/settings/tokens');
    }
    expect(await openSandboxes(core)).toBe(1);
    await host.connect();
    complete();
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
    await expect.poll(() => openSandboxes(core), PATIENCE).toBe(0);

    // The next Worker of the Agent does not start because the grant/secret is withdrawn.
    const next = await startTask(core, seed.team.workspaceId, seed.team.owner);
    expect(await endOfTask(core, host, next, seed.team.owner)).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('no current grant gives it') },
    });
  },
  120_000
);

it('stops a Worker that is about to start on emergency withdrawal, although nobody confirmed that it got the credential', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  let withdrawal: Promise<Reply> | undefined;
  host.answer = async ({ operation }) => {
    if (operation !== 'session.open') return undefined;
    withdrawal = withdraw(core, 'vault.secret-emergency-revoke');
    // The Harness opened the session and did not say so yet.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return undefined;
  };
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject(STOPPED);
  const body = ok(await withdrawal!);
  expect(body.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
  expect(await openSandboxes(core)).toBe(0);
  expect(host.turns).toEqual([]);
}, 120_000);

it('ordinary withdrawal while a Worker starts either blocks delivery or names the Worker', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  let withdrawal: Promise<Reply> | undefined;
  host.answer = async ({ operation }) => {
    if (operation !== 'session.open') return undefined;
    withdrawal = withdraw(core, 'vault.grant-revoke');
    await new Promise((resolve) => setTimeout(resolve, 500));
    return undefined;
  };
  host.worker = completeTurn;
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  const end = await endOfTask(core, host, task, seed.team.owner);
  const reply = ok(await withdrawal!);
  if (end.status === 'completed') {
    expect(reply.keptByTurns.turns).toContainEqual({
      threadId: task.threadId,
      turnId: task.turnId,
    });
  } else {
    expect(host.turns).toEqual([]);
  }
}, 120_000);

it('reports the Worker in stillMayHave while its Host is away, and proves its stop when the Host returns', async () => {
  const { core, host, task } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  await host.disconnect();
  const unproved = ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  expect(unproved).toMatchObject({
    status: 'revoked',
    stoppedTurns: { turns: [], hiddenCount: 0, complete: true },
    stillMayHave: {
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    },
  });
  const previewBefore = ok(
    await core.call(
      'vault.withdrawal-preview',
      { workspaceId, referenceId: secret.referenceId },
      administrator.session
    )
  );
  expect(previewBefore.workersWithValue).toEqual({
    turns: [{ threadId: task.threadId, turnId: task.turnId }],
    hiddenCount: 0,
    complete: true,
  });
  expect(await openSandboxes(core)).toBe(1);

  await host.connect();
  await expect
    .poll(
      async () =>
        ok(
          await core.call(
            'vault.withdrawal-preview',
            { workspaceId, referenceId: secret.referenceId },
            administrator.session
          )
        ).workersWithValue.turns.length,
      PATIENCE
    )
    .toBe(0);
  expect(await openSandboxes(core)).toBe(0);
  expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
}, 120_000);

it('escalates an already-withdrawn secret to emergency withdrawal and stops its running holder', async () => {
  const { core, host, task } = await workerAtWork();
  const ordinary = ok(await withdraw(core, 'vault.secret-revoke'));
  expect(ordinary.keptByTurns.turns).toEqual([{ threadId: task.threadId, turnId: task.turnId }]);
  expect(await openSandboxes(core)).toBe(1);

  const emergency = ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  expect(emergency.stoppedTurns).toEqual({
    turns: [{ threadId: task.threadId, turnId: task.turnId }],
    hiddenCount: 0,
    complete: true,
  });
  expect(emergency.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
  expect(await openSandboxes(core)).toBe(0);
  expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject(STOPPED);
}, 120_000);

it('narrowing a grant is ordinary: it stops no Worker and names the holder without a connected Host', async () => {
  const { core, host, task, complete } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  await host.disconnect();
  const constraints = { targetAgentId: WORKER_AGENT };
  const narrowing = { workspaceId, grantId: secret.grantId, constraints };
  const narrowed = ok(await core.call('vault.grant-narrow', narrowing, administrator.session));
  expect(narrowed.keptByTurns).toEqual({
    turns: [{ threadId: task.threadId, turnId: task.turnId }],
    hiddenCount: 0,
    complete: true,
  });
  expect(await openSandboxes(core)).toBe(1);
  await host.connect();
  complete();
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
}, 120_000);

it('leaves a Worker alone that did not get the credential through the withdrawn grant', async () => {
  const { core, host, task, complete } = await workerAtWork();
  const { workspaceId, administrator, owner } = seed.team;
  const other = { workspaceId, referenceId: secret.referenceId, injectionPath: 'runtime-env' };
  const { grantId } = ok(await core.call('vault.grant-create', other, administrator.session));
  ok(await core.call('vault.grant-revoke', { workspaceId, grantId }, administrator.session));
  complete();
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
}, 120_000);

it('succeeds at once when every Worker that had the credential has ended', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  host.worker = completeTurn;
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
  await expect.poll(() => openSandboxes(core), PATIENCE).toBe(0);
  await host.disconnect();
  const ordinary = ok(await withdraw(core, 'vault.secret-revoke'));
  expect(ordinary.keptByTurns).toEqual({ turns: [], hiddenCount: 0, complete: true });
  const emergency = ok(await withdraw(core, 'vault.secret-emergency-revoke'));
  expect(emergency.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
}, 120_000);
