// openkit-test-platform: posix
import { createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeMissingCheck } from '../test-support/conversation-policy.js';
import { type Core, copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  CANCELLED,
  endOfTask,
  type OutsideHost,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  type DeclaredSecret,
  openWorkersWithSecrets,
  WORKER_ARCHIVE,
} from '../test-support/worker-secret.js';

/*
 * A program in the Sandbox of a Worker can ask for a stored credential when it needs one: the
 * credential programs of Git, Docker, AWS, Kubernetes and Google, and the SSH agent. The anchors are
 * A-VLT-9 to A-VLT-15, A-VLT-17 to A-VLT-20 in docs/core/vault.md.
 */

const SECRET = 'value-behind-the-credential-program-7c21';
const ROTATED = 'value-after-the-rotation-0e84';
const JWT = 'urn:ietf:params:oauth:token-type:jwt';
const KUBERNETES = 'client.authentication.k8s.io/v1';
const KEY = generateKeyPairSync('ed25519');

const program = (id: string, helper: object, credential: object): DeclaredSecret => ({
  id,
  material: JSON.stringify(credential),
  way: { visibility: 'runtime-token', consumer: 'credential-helper', helper },
});
const git = (password: string) => ({ username: 'the-build-user', password });
const CREDENTIALS = {
  git: git(SECRET),
  docker: { Username: 'the-registry-user', Secret: `${SECRET}-docker` },
  aws: { Version: 1, AccessKeyId: 'the-access-key', SecretAccessKey: `${SECRET}-aws` },
  kubernetes: {
    ...{ apiVersion: KUBERNETES, kind: 'ExecCredential' },
    status: { token: `${SECRET}-kubernetes` },
  },
  google: { version: 1, success: true, token_type: JWT, id_token: `${SECRET}-google` },
};
const GIT = program(
  'git',
  { protocol: 'git', scheme: 'https', host: 'git.example.test' },
  CREDENTIALS.git
);
const PROGRAMS = [
  GIT,
  program(
    'docker',
    { protocol: 'docker', serverUrl: 'https://images.example.test' },
    CREDENTIALS.docker
  ),
  program('aws', { protocol: 'aws' }, CREDENTIALS.aws),
  program('kubernetes', { protocol: 'kubernetes', apiVersion: KUBERNETES }, CREDENTIALS.kubernetes),
  program(
    'google',
    { protocol: 'google', audience: 'the-audience', subjectTokenType: JWT },
    CREDENTIALS.google
  ),
];
const PRIVATE_KEY = KEY.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const SSH: DeclaredSecret = {
  id: 'ssh',
  material: PRIVATE_KEY,
  way: { visibility: 'external-handle', consumer: 'ssh-agent' },
};
const ASK_GIT = {
  ...{ protocol: 'git', operation: 'get' },
  attributes: { protocol: 'https', host: 'git.example.test' },
};
const REQUESTS: Readonly<Record<string, object>> = {
  git: ASK_GIT,
  docker: { protocol: 'docker', operation: 'get', target: 'https://images.example.test' },
  aws: { protocol: 'aws', operation: 'get' },
  kubernetes: {
    ...{ protocol: 'kubernetes', operation: 'get' },
    ...{ apiVersion: KUBERNETES, interactive: false },
  },
  google: {
    ...{ protocol: 'google', operation: 'get' },
    ...{ audience: 'the-audience', subjectTokenType: JWT },
  },
};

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

/** Asks Core as the Worker software does for a program in its Sandbox. */
async function ask(turn: WorkerTurn, declarationId: string, request: object, place = {}) {
  const lineage = { ...turn.lineage, ...place };
  const { status, text } = await turn.control('credential-helper', {
    ...{ lineage, declarationId, request },
  });
  return { status, body: JSON.parse(text) };
}

const asAdministrator = async (core: Core, operation: string, input = {}) => {
  const { workspaceId, administrator } = seed.team;
  const requestId = randomUUID();
  return ok(
    await core.call(operation, { workspaceId, ...input }, administrator.session, requestId)
  );
};
const PATIENCE = { timeout: 45_000, interval: 200 };
/** An administrator withdraws the grant of a secret, or the secret itself. */
const withdraw = (
  core: Core,
  target: { readonly grantId: string | undefined } | { readonly referenceId: string | undefined },
  requestId?: string
) => {
  const { workspaceId, administrator } = seed.team;
  const operation = 'grantId' in target ? 'vault.grant-revoke' : 'vault.secret-revoke';
  return core.call(operation, { workspaceId, ...target }, administrator.session, requestId);
};
const deliveredUsesOf = async (core: Core) =>
  (
    (await asAdministrator(core, 'vault.use-list')).vaultUseRecords as Array<
      Record<string, unknown>
    >
  ).filter((use) => use.outcome === 'succeeded' && use.deliveredAt !== null);

/** Runs one Task whose Worker does `work`, and gives how it ended. */
async function runWorker(
  { core, host }: { readonly core: Core; readonly host: OutsideHost },
  work: (turn: WorkerTurn) => Promise<void>
) {
  const { workspaceId, owner } = seed.team;
  let failure: unknown;
  host.worker = async (turn) => {
    await turn.start();
    await work(turn).catch((error: unknown) => {
      failure = error;
    });
    host.leave(turn, WORKER_ARCHIVE);
    accepted(await turn.finish());
  };
  const task = await startTask(core, workspaceId, owner);
  const turn = await workerTurn(host, task);
  const end = await endOfTask(core, host, task, owner);
  if (failure) throw failure;
  return { task, turn, end };
}

const REFUSED = {
  status: 403,
  body: { code: 'credential_helper_unavailable', message: 'Credential unavailable.' },
};

describe('a credential that a program of a Worker asks for', () => {
  it('goes to the program in its own form, and the Host then looks for it in the files', async () => {
    const opened = await openWorkersWithSecrets(seed, PROGRAMS);
    const { core, host } = opened;
    const answers: Record<string, unknown> = {};
    const { turn, end } = await runWorker(opened, async (turn) => {
      for (const [id, request] of Object.entries(REQUESTS))
        answers[id] = await ask(turn, id, request);
    });
    expect(end).toMatchObject({ status: 'completed' });
    for (const [id, credential] of Object.entries(CREDENTIALS))
      expect(answers[id]).toMatchObject({ status: 200, body: { credential } });

    const { spec, session, files } = turn.place;
    for (const given of [turn.package, turn.input, spec, session, [...files.values()].map(String)])
      expect(JSON.stringify(given)).not.toContain(SECRET);
    expect(core.output()).not.toContain(SECRET);
    // The first look is before the Worker starts, and the second one after it asked.
    const [before, after] = host.checks.map(({ runtimeEnv }) => runtimeEnv);
    expect(before).toEqual([]);
    expect(after).toEqual(
      expect.arrayContaining(
        ['', '-docker', '-aws', '-kubernetes', '-google'].map((end) => SECRET + end)
      )
    );
    const uses = await deliveredUsesOf(core);
    expect(uses).toHaveLength(PROGRAMS.length);
    for (const use of uses)
      expect(use).toMatchObject({
        holderKind: 'worker',
        injectionPath: 'runtime-token',
        launchId: turn.lineage.launchId,
      });
  });

  it('lets the SSH agent sign with a key that never leaves Core', async () => {
    const opened = await openWorkersWithSecrets(seed, [SSH]);
    const { core, host } = opened;
    const data = Buffer.from('the challenge of an SSH server');
    const sign = (keyBlob: string) => ({
      protocol: 'ssh-agent',
      operation: 'sign',
      flags: 0,
      keyBlob,
      data: data.toString('base64'),
    });
    const { end } = await runWorker(opened, async (turn) => {
      const listed = await ask(turn, 'ssh', { protocol: 'ssh-agent', operation: 'identities' });
      expect(listed).toMatchObject({ status: 200, body: { identities: [{}] } });
      const [{ keyBlob }] = listed.body.identities;
      const signed = await ask(turn, 'ssh', sign(keyBlob));
      expect(signed.status).toBe(200);
      const signature = Buffer.from(signed.body.signature, 'base64').subarray(-64);
      expect(verify(null, data, createPublicKey(KEY.privateKey), signature)).toBe(true);
      expect(JSON.stringify([listed, signed])).not.toContain('PRIVATE KEY');
      const otherKey = Buffer.from(keyBlob, 'base64');
      otherKey[otherKey.length - 1]! ^= 1;
      expect(await ask(turn, 'ssh', sign(otherKey.toString('base64')))).toEqual(REFUSED);
    });
    expect(end).toMatchObject({ status: 'completed' });
    expect(host.checks.map(({ runtimeEnv }) => runtimeEnv)).toEqual([[], []]);
    expect(await deliveredUsesOf(core)).toMatchObject([
      { holderKind: null, injectionPath: 'external-handle' },
      { holderKind: null, injectionPath: 'external-handle' },
    ]);
  });

  it('is refused with one answer for another target, another name, another Turn or no caller', async () => {
    const opened = await openWorkersWithSecrets(seed, [GIT]);
    const { core } = opened;
    let ended: WorkerTurn | undefined;
    await runWorker(opened, async (turn) => {
      ended = turn;
      const other = { ...ASK_GIT, attributes: { protocol: 'https', host: 'other.example.test' } };
      expect(await ask(turn, 'git', other)).toEqual(REFUSED);
      expect(await ask(turn, 'docker', REQUESTS.docker ?? {})).toEqual(REFUSED);
      expect(await ask(turn, 'git', REQUESTS.aws ?? {})).toEqual(REFUSED);
      const otherTurn = `tu_${randomUUID()}`;
      expect(await ask(turn, 'git', ASK_GIT, { turnId: otherTurn })).toEqual(REFUSED);
      expect(await deliveredUsesOf(core)).toEqual([]);
      expect((await ask(turn, 'git', ASK_GIT)).body.credential).toEqual(git(SECRET));
    });
    expect(await ask(ended as WorkerTurn, 'git', ASK_GIT)).toEqual(REFUSED);
    expect(await deliveredUsesOf(core)).toHaveLength(1);
  });

  it('is the rotated one after a rotation, and none after the grant ended, although the Worker goes on', async () => {
    const opened = await openWorkersWithSecrets(seed, [GIT]);
    const { core, host, stored } = opened;
    const { referenceId, grantId } = stored.get('git') ?? {};
    const requestId = randomUUID();
    const { end } = await runWorker(opened, async (turn) => {
      expect((await ask(turn, 'git', ASK_GIT)).body.credential).toEqual(git(SECRET));
      const material = JSON.stringify(git(ROTATED));
      await asAdministrator(core, 'vault.secret-rotate', { referenceId, material });
      expect((await ask(turn, 'git', ASK_GIT)).body.credential).toEqual(git(ROTATED));
      // Nobody can take back what the Worker got, so the withdrawal names the Turn that keeps it.
      const { threadId, turnId } = turn.lineage;
      expect(ok(await withdraw(core, { grantId }, requestId))).toMatchObject({
        status: 'revoked',
        keptByTurns: { turns: [{ threadId, turnId }], hiddenCount: 0, complete: true },
      });
      expect(await ask(turn, 'git', ASK_GIT)).toEqual(REFUSED);
    });
    expect(end).toMatchObject({ status: 'completed' });
    expect(host.checks.at(-1)?.runtimeEnv).toEqual(expect.arrayContaining([SECRET, ROTATED]));
    const uses = await deliveredUsesOf(core);
    expect(uses).toHaveLength(2);
    for (const use of uses) expect(use.holderKind).toBe('worker');
    await expect
      .poll(async () => ok(await withdraw(core, { grantId }, requestId)).keptByTurns, PATIENCE)
      .toEqual({ turns: [], hiddenCount: 0, complete: true });
  });

  it('is taken away from the Worker that got it when a person stops its Turn', async () => {
    const { core, host, stored } = await openWorkersWithSecrets(seed, [GIT]);
    const { workspaceId, owner } = seed.team;
    let interrupt = () => {};
    const interrupted = new Promise<void>((resolve) => {
      interrupt = resolve;
    });
    host.answer = ({ operation }) => {
      if (operation === 'turn.interrupt') interrupt();
      return undefined;
    };
    let hasAsked = () => {};
    const asked = new Promise<void>((resolve) => {
      hasAsked = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      await ask(turn, 'git', ASK_GIT);
      hasAsked();
      await interrupted;
      accepted(await turn.finish(CANCELLED));
    };
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    await asked;
    const { referenceId } = stored.get('git') ?? {};
    const { threadId, turnId } = task;
    // The same request, also by its identity, gives the current list each time.
    const requestId = randomUUID();
    const keptByTurns = async () =>
      ok(await withdraw(core, { referenceId }, requestId)).keptByTurns;
    expect(await keptByTurns()).toEqual({
      turns: [{ threadId, turnId }],
      hiddenCount: 0,
      complete: true,
    });
    ok(await core.call('turn.interrupt', { ...task }, owner.session));
    await expect.poll(keptByTurns, PATIENCE).toEqual({
      turns: [],
      hiddenCount: 0,
      complete: true,
    });
    expect(await countOpenSandboxes(core, seed)).toBe(0);
  }, 120_000);

  it('stays in the answer of the withdrawal after the Turn ended, until the Host proves the stop of the Sandbox', async () => {
    const opened = await openWorkersWithSecrets(seed, [GIT]);
    const { core, host, stored } = opened;
    const { grantId } = stored.get('git') ?? {};
    const requestId = randomUUID();
    const keptByTurns = async () => ok(await withdraw(core, { grantId }, requestId)).keptByTurns;
    // The Turn ends without the files of its Worker, and nobody proves that the Sandbox stopped.
    host.collected = (mode) => (mode === 'capture' ? { outcome: 'effect_failed' } : undefined);
    host.stops = false;
    const { end, turn } = await runWorker(opened, async (turn) => {
      expect((await ask(turn, 'git', ASK_GIT)).status).toBe(200);
    });
    expect(end).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_collection_failed' },
    });
    expect(await countOpenSandboxes(core, seed)).toBe(1);
    const { threadId, turnId } = turn.lineage;
    expect(await keptByTurns()).toEqual({
      turns: [{ threadId, turnId }],
      hiddenCount: 0,
      complete: true,
    });
    host.collected = () => undefined;
    host.stops = true;
    await expect.poll(keptByTurns, PATIENCE).toEqual({
      turns: [],
      hiddenCount: 0,
      complete: true,
    });
    expect(await countOpenSandboxes(core, seed)).toBe(0);
  }, 120_000);

  it('is withdrawn at once while a Worker never asked for it, or only let the SSH agent sign with it', async () => {
    const opened = await openWorkersWithSecrets(seed, [GIT, SSH]);
    const { core, stored } = opened;
    const identities = { protocol: 'ssh-agent', operation: 'identities' };
    const { end } = await runWorker(opened, async (turn) => {
      expect((await ask(turn, 'ssh', identities)).status).toBe(200);
      for (const { grantId } of stored.values())
        expect(ok(await withdraw(core, { grantId })).keptByTurns).toEqual({
          turns: [],
          hiddenCount: 0,
          complete: true,
        });
      expect(await ask(turn, 'ssh', identities)).toEqual(REFUSED);
      expect(await ask(turn, 'git', ASK_GIT)).toEqual(REFUSED);
    });
    expect(end).toMatchObject({ status: 'completed' });
  });

  it('is looked for in the files also when Core started again after the request', async () => {
    const { core, host } = await openWorkersWithSecrets(seed, [GIT, SSH]);
    let isGone = () => {};
    const gone = new Promise<void>((resolve) => {
      isGone = resolve;
    });
    host.beforeChecks = async (mode) => {
      if (mode === 'baseline') return;
      await core.kill();
      isGone();
    };
    host.worker = async (turn) => {
      await turn.start();
      await ask(turn, 'git', ASK_GIT);
      host.leave(turn, WORKER_ARCHIVE);
      accepted(await turn.finish());
    };
    await startTask(core, seed.team.workspaceId, seed.team.owner);
    await gone;
    await host.disconnect();
    host.beforeChecks = async () => {};
    const later = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await host.connect();
    await expect.poll(() => countOpenSandboxes(later, seed), { timeout: 60_000 }).toBe(0);
    expect(host.failure).toBeUndefined();
    expect(host.checks.at(-1)?.runtimeEnv.toSorted()).toEqual(
      ['the-build-user', SECRET].toSorted()
    );
    expect(await deliveredUsesOf(later)).toHaveLength(1);
  }, 120_000);

  it('is refused when the saved Policy wants a check that cannot run', async () => {
    const { workspaceId, owner } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    await arrangeMissingCheck(dataRoot, seed.team.administrator.userId, {
      ...{ workspaceId, operation: 'vault.binding-deliver', right: 'vault.use' },
      userId: owner.userId,
    });
    const opened = await openWorkersWithSecrets({ ...seed, team: { ...seed.team, dataRoot } }, [
      GIT,
    ]);
    await runWorker(opened, async (turn) => {
      expect(await ask(turn, 'git', ASK_GIT)).toEqual(REFUSED);
    });
    expect(await deliveredUsesOf(opened.core)).toEqual([]);
  });
});
