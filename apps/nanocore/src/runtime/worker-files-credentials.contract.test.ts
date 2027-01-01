// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CHANGED_FILE,
  completeTurn,
  endOfTask,
  type OutsideHost,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { storedBytes } from '../test-support/vault-values.js';
import { released } from '../test-support/worker-files.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
  takeSecretFromAgent,
} from '../test-support/worker-secret.js';
import { sharedWorkers } from '../test-support/worker-tools.js';

/*
 * Core takes the files of a Worker only after the Host looked in them for every credential that this
 * Worker got. The anchors are A-VLT-3 and A-VLT-15 in docs/core/vault.md, and the collection of files
 * in docs/core/runtime-model.md.
 */

const SECRET = 'value-of-the-stored-token-52c8';
/** Files without a credential, which no other case leaves. */
const cleanFiles = () =>
  Buffer.from(
    `OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:what the person asked for ${randomUUID()}\n`
  );
const CLEAN = cleanFiles();
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** The credentials that one Worker got into its Sandbox. */
const receivedBy = ({ place: { session } }: WorkerTurn) => ({
  secrets: Object.values(session.runtimeEnvironment ?? {}) as string[],
  loopback: [session.capabilityLoopbackCredential, session.inferenceLoopbackCredential],
});
const checksFor = (turn: WorkerTurn) => {
  const { secrets, loopback } = receivedBy(turn);
  return { runtimeEnv: secrets, loopbackDigests: loopback.map(sha256) };
};

/** Lets each Worker leave these files. */
const leaves = (host: OutsideHost, files: (turn: WorkerTurn) => Buffer) => {
  host.worker = async (turn) => {
    host.leave(turn, files(turn));
    await completeTurn(turn);
  };
};

/** Runs one Task to its end. Without a Thread it gets a new one. */
const runTask = async (core: Core, host: OutsideHost, threadId?: string) => {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner, threadId);
  return { task, end: await endOfTask(core, host, task, owner) };
};

describe('while Core runs', () => {
  const { opened, endWithCase } = sharedWorkers(
    () => seed,
    () => openWorkersWithSecret(seed, secret)
  );
  /** What Core writes for the operator from now on. */
  const outputFromNow = () => {
    const { core } = opened();
    const { length } = core.output();
    return () => core.output().slice(length);
  };
  /** Runs one Task to its end, and ends its Worker with the case. */
  const runHere = async (threadId?: string) => {
    const { core, host } = opened();
    const { workspaceId, owner } = seed.team;
    const task = await startTask(core, workspaceId, owner, threadId);
    endWithCase(task, owner);
    return { task, end: await endOfTask(core, host, task, owner) };
  };

  it('gives the Host exactly the credentials of this Worker, and keeps no value of them', async () => {
    const { core, host } = opened();
    const clean = cleanFiles();
    leaves(host, () => clean);
    expect((await runHere()).end).toMatchObject({ status: 'completed' });
    const [turn] = host.turns as [WorkerTurn];
    const { secrets, loopback } = receivedBy(turn);
    expect(secrets).toEqual([SECRET]);
    // The first request reads the directory before the Worker can change it, the second one after.
    expect(host.checks).toEqual([checksFor(turn), checksFor(turn)]);

    await released(core, seed);
    const stored = await storedBytes(core);
    // The changed files are there, so this looks at the right place.
    expect(stored.includes(clean)).toBe(true);
    for (const value of [...secrets, ...loopback])
      expect([stored.includes(value), core.output().includes(value)]).toEqual([false, false]);
  });

  it.each([
    ['the stored secret', (turn: WorkerTurn) => receivedBy(turn).secrets[0]],
    ['the credential for tools', (turn: WorkerTurn) => receivedBy(turn).loopback[0]],
    ['the credential for models', (turn: WorkerTurn) => receivedBy(turn).loopback[1]],
  ])(
    'takes the changes only after somebody removed %s from the files, and holds no Sandbox for them',
    async (_name, credential) => {
      const { core, host } = opened();
      const output = outputFromNow();
      leaves(host, (turn) => Buffer.from(`content:export GH_TOKEN=${credential(turn)}\n`));
      const { task, end } = await runHere();
      expect(end).toMatchObject({
        status: 'failed',
        error: {
          code: 'worker_files_contain_secret',
          message: expect.stringMatching(
            new RegExp(`contain one of its credentials.*found it in "${CHANGED_FILE}"`)
          ),
        },
      });
      await released(core, seed);
      // The work can be private, so the operator gets the reason without the name of the file.
      expect(output()).toContain('contain one of its credentials');
      expect(output()).not.toContain(CHANGED_FILE);
      // The answer is final, so Core did not ask for the same files again.
      expect(host.checks).toHaveLength(2);
      expect((await storedBytes(core)).includes('export GH_TOKEN')).toBe(false);

      // The next Worker of the Thread works in the same directory and repairs the file.
      const clean = cleanFiles();
      leaves(host, () => clean);
      expect((await runHere(task.threadId)).end).toMatchObject({ status: 'completed' });
      const stored = await storedBytes(core);
      expect([stored.includes(clean), stored.includes('export GH_TOKEN')]).toEqual([true, false]);
    },
    120_000
  );

  it('asks the Host again when it could not send the files', async () => {
    const { core, host } = opened();
    const clean = cleanFiles();
    leaves(host, () => clean);
    let failures = 2;
    host.beforeChecks = async (mode) => {
      if (mode === 'capture' && failures-- > 0) throw new Error('The Host cannot ask Core.');
    };
    expect((await runHere()).end).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_collection_failed' },
    });
    await released(core, seed);
    expect((await storedBytes(core)).includes(clean)).toBe(true);
  });

  it('gives the reason of the Host when it cannot read the files, and holds nothing for them', async () => {
    const { core, host } = opened();
    const output = outputFromNow();
    const refusal = { outcome: 'recovery_required', cause: 'snapshot_unavailable' };
    host.collected = (mode) => (mode === 'capture' ? refusal : undefined);
    host.worker = completeTurn;
    const { task, end } = await runHere();
    expect(end).toMatchObject({
      status: 'failed',
      error: {
        code: 'workspace_collection_failed',
        message: expect.stringContaining('snapshot_unavailable'),
      },
    });
    await released(core, seed);
    // The operator gets the same reason as the person.
    expect(output()).toContain('snapshot_unavailable');
    expect(host.checks).toHaveLength(2);

    host.collected = () => undefined;
    expect((await runHere(task.threadId)).end).toMatchObject({ status: 'completed' });
  });

  it('does not start a Worker whose repository contains a secret that it would get', async () => {
    const { host } = opened();
    const hit = { outcome: 'credential_hit', file: 'config/ci.env' };
    host.collected = (mode) => (mode === 'baseline' ? hit : undefined);
    expect((await runHere()).end).toMatchObject({
      status: 'failed',
      error: { message: expect.stringMatching(/repository contains a secret.*"config\/ci\.env"/) },
    });
    expect(host.turns).toEqual([]);
  });
});

it('refuses a directory again while it still has the secret of an earlier Worker', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  leaves(host, () => Buffer.from(`content:export GH_TOKEN=${SECRET}\n`));
  const { task } = await runTask(core, host);
  await released(core, seed);

  // The next Worker does not get this secret, and changes nothing.
  await takeSecretFromAgent(core, seed);
  await host.disconnect();
  await core.stop();
  const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  await host.connect();
  host.worker = completeTurn;
  expect((await runTask(again, host, task.threadId)).end).toMatchObject({
    status: 'failed',
    error: { message: expect.stringContaining('contain one of its credentials') },
  });
  expect(host.turns).toHaveLength(2);
  expect(receivedBy(host.turns[1] as WorkerTurn).secrets).toEqual([]);
  expect(host.checks.at(-1)?.runtimeEnv).toEqual([SECRET]);
  expect((await storedBytes(again)).includes('export GH_TOKEN')).toBe(false);
}, 120_000);

it('closes a directory with the secret of an earlier Worker when that secret was rotated', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  const { workspaceId, administrator } = seed.team;
  leaves(host, () => Buffer.from(`content:export GH_TOKEN=${SECRET}\n`));
  const { task } = await runTask(core, host);
  await released(core, seed);
  const { referenceId } = secret;
  const rotation = { workspaceId, referenceId, material: 'value-after-the-rotation-91d3' };
  ok(await core.call('vault.secret-rotate', rotation, administrator.session));

  // The Vault does not give the earlier value any more, so nobody can look for it.
  host.worker = completeTurn;
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({
    status: 'failed',
    error: { message: expect.stringMatching(new RegExp(`${secret.referenceId}.*Make a new Task`)) },
  });
  expect(host.turns).toHaveLength(1);
  expect((await runTask(core, host)).end).toMatchObject({ status: 'completed' });
}, 120_000);

it('goes on in a directory after a Worker that never got its Turn, when its secret was rotated', async () => {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  const { workspaceId, administrator } = seed.team;
  leaves(host, () => CLEAN);
  const { task } = await runTask(core, host);
  await released(core, seed);
  const { answer } = host;
  let refused = 0;
  host.answer = ({ operation }) => {
    if (operation !== 'session.open') return undefined;
    refused += 1;
    return { disposition: 'refused', body: { reasonCode: 'dependency_failed' } };
  };
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({ status: 'failed' });
  expect(refused).toBeGreaterThan(0);
  await released(core, seed);
  host.answer = answer;
  const { referenceId } = secret;
  const rotation = { workspaceId, referenceId, material: 'value-after-the-rotation-91d3' };
  ok(await core.call('vault.secret-rotate', rotation, administrator.session));

  // It left no files, so nobody needs the value that it had.
  leaves(host, () => Buffer.concat([CLEAN, Buffer.from('content:the next step\n')]));
  const { end } = await runTask(core, host, task.threadId);
  expect(end).toMatchObject({ status: 'completed' });
  expect(host.turns).toHaveLength(2);
}, 120_000);

/** The Worker is done, and Core is gone at the moment when the Host asks what to look for. */
async function goneBeforeTheChecks() {
  const { core, host } = await openWorkersWithSecret(seed, secret);
  leaves(host, () => CLEAN);
  let isGone = () => {};
  const gone = new Promise<void>((resolve) => {
    isGone = resolve;
  });
  host.beforeChecks = async (mode) => {
    if (mode === 'baseline') return;
    await core.kill();
    isGone();
  };
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await gone;
  await host.disconnect();
  host.beforeChecks = async () => {};
  const { dataRoot } = core;
  return { host, task, restart: () => startCore({ dataRoot, mode: 'server', identified: true }) };
}

it('looks for the same credentials after Core started again, and then takes the files', async () => {
  const { host, task, restart } = await goneBeforeTheChecks();
  const [turn] = host.turns as [WorkerTurn];
  const core = await restart();
  await host.connect();
  await released(core, seed);
  expect(host.failure).toBeUndefined();
  expect(host.checks).toEqual([checksFor(turn), checksFor(turn)]);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(true);
  // A-FLT-57: the Worker reported this end to the Core that was lost.
  expect((await readTask(core, task, seed.team.owner)).status).toBe('completed');
}, 120_000);

/** Core records the files of the Worker as not collected, because it cannot check them any more. */
async function filesWithoutChecks(end: 'vault.secret-revoke' | 'vault.grant-revoke') {
  const { host, task, restart } = await goneBeforeTheChecks();
  const { workspaceId, administrator, owner } = seed.team;
  const { referenceId, grantId } = secret;
  let core = await restart();
  const id = end === 'vault.secret-revoke' ? { referenceId } : { grantId };
  // Ordinary withdrawal succeeds without a connected Host and names the uncollected holder Turn.
  const revoked = ok(await core.call(end, { workspaceId, ...id }, administrator.session));
  expect(revoked.keptByTurns).toEqual({
    turns: [{ threadId: task.threadId, turnId: task.turnId }],
    hiddenCount: 0,
    complete: true,
  });
  const list = end === 'vault.secret-revoke' ? 'vault.reference-list' : 'vault.grant-list';
  const { items } = ok(await core.call(list, { workspaceId }, administrator.session));
  expect(items).toContainEqual(expect.objectContaining({ ...id, status: 'revoked' }));
  await host.connect();
  await released(core, seed);
  expect(core.output()).toContain('no longer has a credential');
  // Only the first directory was checked; nobody asked the Host for files that Core cannot check.
  expect(host.checks).toHaveLength(1);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(false);
  // A-FLT-57: the Worker reported its end and its answer is stored, so the person reads what is missing.
  expect(await readTask(core, task, owner)).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
      message: expect.stringContaining('no longer has a credential'),
    },
  });

  // From now on the Agent works without this secret.
  await takeSecretFromAgent(core, seed);
  await host.disconnect();
  await core.stop();
  core = await restart();
  await host.connect();
  host.worker = completeTurn;
  return { core, host, task };
}

it('starts no Worker in a directory that nobody can check, and works in a new one', async () => {
  const { core, host, task } = await filesWithoutChecks('vault.secret-revoke');
  const { end } = await runTask(core, host, task.threadId);
  expect(end).toMatchObject({
    status: 'failed',
    error: {
      code: 'worker-secret-unavailable',
      message: expect.stringMatching(new RegExp(`${secret.referenceId}.*Make a new Task`)),
    },
  });
  expect(end.error.message).not.toContain('Give a grant');
  expect(host.turns).toHaveLength(1);
  expect((await runTask(core, host)).end).toMatchObject({ status: 'completed' });
}, 180_000);

it('works again in a directory when a new grant gives Core the secret back, and brings its files', async () => {
  const { core, host, task } = await filesWithoutChecks('vault.grant-revoke');
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({
    status: 'failed',
    error: {
      message: expect.stringMatching(new RegExp(`${secret.grantId}.*Give a grant for this secret`)),
    },
  });
  const { workspaceId, administrator } = seed.team;
  const { referenceId } = secret;
  const grant = { workspaceId, referenceId, injectionPath: 'runtime-env' };
  ok(await core.call('vault.grant-create', grant, administrator.session));
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({ status: 'completed' });
  expect(host.checks.at(-1)?.runtimeEnv).toEqual([SECRET]);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(true);
}, 180_000);
