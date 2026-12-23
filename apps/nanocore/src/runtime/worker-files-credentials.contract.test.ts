// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  CHANGED_FILE,
  completeTurn,
  endOfTask,
  type OutsideHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';

/*
 * Core takes the files of a Worker only after the Host looked in them for every credential that this
 * Worker got. The anchors are A-VLT-3 and A-VLT-15 in docs/core/vault.md, and the collection of files
 * in docs/core/runtime-model.md.
 */

const SECRET = 'value-of-the-stored-token-52c8';
const CLEAN = Buffer.from(
  'OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:what the person asked for\n'
);
const PATIENCE = { timeout: 45_000, interval: 100 };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

let provider: ModelProvider;
let seed: WorkerSeed;
let grantId: string;
let referenceId: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, workspaceId, administrator } = seed.team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const secret = { workspaceId, secretKind: 'github-token', material: SECRET };
  ({ referenceId } = ok(await core.call('vault.secret-create', secret, administrator.session)));
  const grant = { workspaceId, referenceId, injectionPath: 'runtime-env' };
  ({ grantId } = ok(await core.call('vault.grant-create', grant, administrator.session)));
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

// biome-ignore lint/suspicious/noExplicitAny: Authored configuration in the form of its file.
async function edit(path: string, change: (config: any) => void): Promise<void> {
  const config = JSON.parse(await readFile(path, 'utf8'));
  change(config);
  await writeFile(path, JSON.stringify(config));
}

/** Lets the Agent work without the stored secret. Core reads this when it starts. */
async function takeSecretFromAgent({ dataRoot }: Core): Promise<void> {
  await edit(join(dataRoot, 'config', 'agents/codex.agent.jsonc'), (agent) => {
    agent.sandbox.credentialDeclarations = [];
  });
  await edit(
    join(dataRoot, 'workspaces', seed.team.workspaceId, 'config', 'workspace.jsonc'),
    ({ workspace }) => {
      workspace.agents = [{ agentId: WORKER_AGENT }];
    }
  );
}

/** Starts Core with an Agent whose Workers get the stored secret. */
function openWorkersWithSecret(): Promise<{ core: Core; host: OutsideHost }> {
  const requirementId = 'github-token';
  return openWorkers(seed, async (dataRoot) => {
    await edit(join(dataRoot, 'config', 'agents/codex.agent.jsonc'), (agent) => {
      agent.sandbox.credentialDeclarations = [
        {
          ...{ id: 'github-environment', requirementId, required: true },
          ...{ visibility: 'runtime-env', targetEnvVarName: 'GH_TOKEN' },
          purpose: 'Read the repositories of the team.',
        },
      ];
    });
    const { workspaceId } = seed.team;
    await edit(
      join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
      ({ workspace }) => {
        const credentialBindings = [{ requirementId, vaultGrantId: grantId }];
        workspace.agents = [{ agentId: WORKER_AGENT, credentialBindings }];
      }
    );
  });
}

/** The credentials that one Worker got into its Sandbox. */
const receivedBy = ({ place: { session } }: WorkerTurn) => ({
  secrets: Object.values(session.runtimeEnvironment) as string[],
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

async function heldSandboxes(core: Core): Promise<number> {
  const { items } = ok(
    await core.call('administration.cleanup-read', {}, seed.team.administrator.session)
  );
  return items.filter(({ source }: { source: string }) => source === 'sandbox-runtime').length;
}
const released = (core: Core) => expect.poll(() => heldSandboxes(core), PATIENCE).toBe(0);
/** Runs one Task to its end. Without a Thread it gets a new one. */
const runTask = async (core: Core, host: OutsideHost, threadId?: string) => {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner, threadId);
  return { task, end: await endOfTask(core, host, task, owner) };
};

/** Every byte that Core stores under its Data Root. */
async function storedBytes(core: Core): Promise<Buffer> {
  const names = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
  const files = names.filter((entry) => entry.isFile());
  return Buffer.concat(
    await Promise.all(files.map(({ parentPath, name }) => readFile(join(parentPath, name))))
  );
}

it('gives the Host exactly the credentials of this Worker, and keeps no value of them', async () => {
  const { core, host } = await openWorkersWithSecret();
  leaves(host, () => CLEAN);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end).toMatchObject({ status: 'completed' });
  const [turn] = host.turns as [WorkerTurn];
  const { secrets, loopback } = receivedBy(turn);
  expect(secrets).toEqual([SECRET]);
  // The first request reads the directory before the Worker can change it, the second one after.
  expect(host.checks).toEqual([checksFor(turn), checksFor(turn)]);

  await released(core);
  const stored = await storedBytes(core);
  // The changed files are there, so this looks at the right place.
  expect(stored.includes(CLEAN)).toBe(true);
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
    const { core, host } = await openWorkersWithSecret();
    leaves(host, (turn) => Buffer.from(`content:export GH_TOKEN=${credential(turn)}\n`));
    const { task, end } = await runTask(core, host);
    expect(end).toMatchObject({
      status: 'failed',
      error: {
        code: 'workspace_collection_failed',
        message: expect.stringMatching(
          new RegExp(`contain one of its credentials.*found it in "${CHANGED_FILE}"`)
        ),
      },
    });
    await released(core);
    // The work can be private, so the operator gets the reason without the name of the file.
    expect(core.output()).toContain('contain one of its credentials');
    expect(core.output()).not.toContain(CHANGED_FILE);
    // The answer is final, so Core did not ask for the same files again.
    expect(host.checks).toHaveLength(2);
    expect((await storedBytes(core)).includes('export GH_TOKEN')).toBe(false);

    // The next Worker of the Thread works in the same directory and repairs the file.
    leaves(host, () => CLEAN);
    expect((await runTask(core, host, task.threadId)).end).toMatchObject({ status: 'completed' });
    const stored = await storedBytes(core);
    expect([stored.includes(CLEAN), stored.includes('export GH_TOKEN')]).toEqual([true, false]);
  },
  120_000
);

it('refuses a directory again while it still has the secret of an earlier Worker', async () => {
  const { core, host } = await openWorkersWithSecret();
  leaves(host, () => Buffer.from(`content:export GH_TOKEN=${SECRET}\n`));
  const { task } = await runTask(core, host);
  await released(core);

  // The next Worker does not get this secret, and changes nothing.
  await host.disconnect();
  await core.stop();
  await takeSecretFromAgent(core);
  const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  await host.connect();
  host.worker = completeTurn;
  expect((await runTask(again, host, task.threadId)).end).toMatchObject({
    status: 'failed',
    error: { message: expect.stringContaining('contain one of its credentials') },
  });
  expect(host.checks.at(-1)?.runtimeEnv).toEqual([SECRET]);
  expect((await storedBytes(again)).includes('export GH_TOKEN')).toBe(false);
}, 120_000);

it('closes a directory with the secret of an earlier Worker when that secret was rotated', async () => {
  const { core, host } = await openWorkersWithSecret();
  const { workspaceId, administrator } = seed.team;
  leaves(host, () => Buffer.from(`content:export GH_TOKEN=${SECRET}\n`));
  const { task } = await runTask(core, host);
  await released(core);
  const secret = { workspaceId, referenceId, material: 'value-after-the-rotation-91d3' };
  ok(await core.call('vault.secret-rotate', secret, administrator.session));

  // The Vault does not give the earlier value any more, so nobody can look for it.
  host.worker = completeTurn;
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({
    status: 'failed',
    error: { message: expect.stringMatching(new RegExp(`${referenceId}.*Make a new Task`)) },
  });
  expect(host.turns).toHaveLength(1);
  expect((await runTask(core, host)).end).toMatchObject({ status: 'completed' });
}, 120_000);

it('asks the Host again when it could not send the files', async () => {
  const { core, host } = await openWorkersWithSecret();
  const { workspaceId, owner } = seed.team;
  leaves(host, () => CLEAN);
  let failures = 2;
  host.beforeChecks = async (mode) => {
    if (mode === 'capture' && failures-- > 0) throw new Error('The Host cannot ask Core.');
  };
  const task = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: { code: 'workspace_collection_failed' },
  });
  await released(core);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(true);
});

it('gives the reason of the Host when it cannot read the files, and holds nothing for them', async () => {
  const { core, host } = await openWorkersWithSecret();
  const { workspaceId, owner } = seed.team;
  const refusal = { outcome: 'recovery_required', cause: 'snapshot_unavailable' };
  host.collected = (mode) => (mode === 'capture' ? refusal : undefined);
  const task = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    status: 'failed',
    error: {
      code: 'workspace_collection_failed',
      message: expect.stringContaining('snapshot_unavailable'),
    },
  });
  await released(core);
  // The operator gets the same reason as the person.
  expect(core.output()).toContain('Its reason is snapshot_unavailable.');
  expect(host.checks).toHaveLength(2);

  host.collected = () => undefined;
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({ status: 'completed' });
});

it('does not start a Worker whose repository contains a secret that it would get', async () => {
  const { core, host } = await openWorkersWithSecret();
  const hit = { outcome: 'credential_hit', file: 'config/ci.env' };
  host.collected = (mode) => (mode === 'baseline' ? hit : undefined);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end).toMatchObject({
    status: 'failed',
    error: { message: expect.stringMatching(/repository contains a secret.*"config\/ci\.env"/) },
  });
  expect(host.turns).toEqual([]);
});

/** The Worker is done, and Core is gone at the moment when the Host asks what to look for. */
async function goneBeforeTheChecks() {
  const { core, host } = await openWorkersWithSecret();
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
  await released(core);
  expect(host.failure).toBeUndefined();
  expect(host.checks).toEqual([checksFor(turn), checksFor(turn)]);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(true);
  expect((await readTask(core, task, seed.team.owner)).status).toBe('interrupted');
}, 120_000);

/** Core records the files of the Worker as not collected, because it cannot check them any more. */
async function filesWithoutChecks(end: 'vault.secret-revoke' | 'vault.grant-revoke') {
  const { host, task, restart } = await goneBeforeTheChecks();
  const { workspaceId, administrator, owner } = seed.team;
  let core = await restart();
  const id = end === 'vault.secret-revoke' ? { referenceId } : { grantId };
  // The reply asks for an inspection while a Sandbox still has the secret. The Vault gives it no more.
  await core.call(end, { workspaceId, ...id }, administrator.session);
  const list = end === 'vault.secret-revoke' ? 'vault.reference-list' : 'vault.grant-list';
  const { items } = ok(await core.call(list, { workspaceId }, administrator.session));
  expect(items).toContainEqual(expect.objectContaining({ ...id, status: 'revoked' }));
  await host.connect();
  await released(core);
  expect(core.output()).toContain('no longer has a credential');
  // Only the first directory was checked; nobody asked the Host for files that Core cannot check.
  expect(host.checks).toHaveLength(1);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(false);
  expect((await readTask(core, task, owner)).status).toBe('interrupted');

  // From now on the Agent works without this secret.
  await host.disconnect();
  await core.stop();
  await takeSecretFromAgent(core);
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
      message: expect.stringMatching(new RegExp(`${referenceId}.*Make a new Task`)),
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
      message: expect.stringMatching(new RegExp(`${grantId}.*Give a grant for this secret`)),
    },
  });
  const { workspaceId, administrator } = seed.team;
  const grant = { workspaceId, referenceId, injectionPath: 'runtime-env' };
  ok(await core.call('vault.grant-create', grant, administrator.session));
  expect((await runTask(core, host, task.threadId)).end).toMatchObject({ status: 'completed' });
  expect(host.checks.at(-1)?.runtimeEnv).toEqual([SECRET]);
  expect((await storedBytes(core)).includes(CLEAN)).toBe(true);
}, 180_000);
