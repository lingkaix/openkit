// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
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

/** Starts Core with an Agent whose Workers get the stored secret. */
function openWorkersWithSecret(): Promise<{ core: Core; host: OutsideHost }> {
  // biome-ignore lint/suspicious/noExplicitAny: Authored configuration in the form of its file.
  const edit = async (path: string, change: (config: any) => void) => {
    const config = JSON.parse(await readFile(path, 'utf8'));
    change(config);
    await writeFile(path, JSON.stringify(config));
  };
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
/** Core looks at a held Sandbox at least twice each second, so a release would follow in this time. */
const staysHeld = async (core: Core) => {
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await heldSandboxes(core)).toBe(1);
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
  'does not take files that contain %s, and keeps the Sandbox that has them',
  async (_name, credential) => {
    const { core, host } = await openWorkersWithSecret();
    const { workspaceId, owner } = seed.team;
    leaves(host, (turn) => Buffer.from(`content:export GH_TOKEN=${credential(turn)}\n`));
    const task = await startTask(core, workspaceId, owner);
    const end = await endOfTask(core, host, task, owner);
    expect(end).toMatchObject({
      status: 'failed',
      error: {
        code: 'workspace_collection_failed',
        message: expect.stringContaining('contain one of its credentials'),
      },
    });
    await staysHeld(core);
    // The answer is final, so Core did not ask for the same files again.
    expect(host.checks).toHaveLength(2);
    expect((await storedBytes(core)).includes('export GH_TOKEN')).toBe(false);
  }
);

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

it('keeps the reason of the Host when it cannot read the files, and does not ask again', async () => {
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
  await staysHeld(core);
  // The stored answer gives the same reason to the operator as the first reply gave to the person.
  expect(core.output()).toContain('Its reason is snapshot_unavailable.');
  expect(host.checks).toHaveLength(2);
});

it('does not start a Worker whose repository contains a secret that it would get', async () => {
  const { core, host } = await openWorkersWithSecret();
  host.collected = (mode) => (mode === 'baseline' ? { outcome: 'credential_hit' } : undefined);
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  const end = await endOfTask(core, host, task, seed.team.owner);
  expect(end).toMatchObject({
    status: 'failed',
    error: { message: expect.stringContaining('repository contains a secret') },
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

it.each([
  ['a secret of the Worker was revoked', 'vault.secret-revoke', 'vault.reference-list'],
  ['the grant of a secret was revoked', 'vault.grant-revoke', 'vault.grant-list'],
])(
  'does not take files that it cannot check, because %s',
  async (_name, end, list) => {
    const { host, task, restart } = await goneBeforeTheChecks();
    const { workspaceId, administrator, owner } = seed.team;
    const core = await restart();
    const id = end === 'vault.secret-revoke' ? { referenceId } : { grantId };
    // The reply asks for an inspection while a Sandbox still has the secret. The Vault gives it no more.
    await core.call(end, { workspaceId, ...id }, administrator.session);
    const { items } = ok(await core.call(list, { workspaceId }, administrator.session));
    expect(items).toContainEqual(expect.objectContaining({ ...id, status: 'revoked' }));
    await host.connect();
    await expect.poll(() => core.output(), PATIENCE).toContain('no longer has a credential');
    await staysHeld(core);
    // Only the first directory was checked; nobody asked the Host for files that Core cannot check.
    expect(host.checks).toHaveLength(1);
    expect((await storedBytes(core)).includes(CLEAN)).toBe(false);
    expect((await readTask(core, task, owner)).status).toBe('interrupted');
  },
  120_000
);
