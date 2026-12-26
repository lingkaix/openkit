// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeMissingCheck } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  type Reply,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  openWorkersWithSecrets,
  type StoredSecret,
  storeSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';

/*
 * A person can take a stored secret back from one Worker, while its grant goes on for the next one, and
 * can ask for the proof that a Worker got it. The anchors are A-VLT-9, A-VLT-13, A-VLT-18 and A-VLT-22
 * in docs/core/vault.md.
 */

const SECRET = 'value-of-the-secret-of-one-worker-52fd';
const PATIENCE = { timeout: 45_000, interval: 200 };
const REMOVED =
  'A person revoked the use of a secret by one Worker. The Worker can have the value until the stop of its Sandbox is proved.';

let provider: ModelProvider;
let seed: WorkerSeed;
const secrets = new Map<StoredSecret['injectionPath'], StoredSecret>();

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  for (const path of ['runtime-file', 'runtime-env'] as const)
    secrets.set(path, await storeSecret(seed, SECRET, path));
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>> & { readonly requestId?: string } = {},
  person: Person = seed.team.administrator
): Promise<Reply> =>
  core.call(
    operation,
    { workspaceId: seed.team.workspaceId, ...input },
    person.session,
    input.requestId ?? randomUUID()
  );
const usesOf = async (core: Core) =>
  ok(await call(core, 'vault.use-list')).vaultUseRecords as Array<Record<string, unknown>>;
const deliveredUsesOf = async (core: Core) =>
  (await usesOf(core)).filter((use) => use.outcome === 'succeeded' && use.deliveredAt !== null);
const auditOf = async (core: Core, operation: string) =>
  ok(await call(core, 'audit.workspace-list'))
    .auditEvents.filter(({ action }: { action: string }) => action === operation)
    .map(({ outcome, summary }: { outcome: string; summary: string }) => [outcome, summary]);

/** A Worker at work with the secret, and the names of its use. */
async function workerAtWork(
  path: StoredSecret['injectionPath'] = 'runtime-file',
  from: WorkerSeed = seed
) {
  const worker = await workerWithSecretAtWork(from, secrets.get(path)!);
  const [{ useId }] = (await deliveredUsesOf(worker.core)) as [{ useId: string }];
  const use = { bindingThreadId: worker.task.threadId, useId };
  return {
    ...worker,
    revocation: { ...use, requestId: randomUUID() },
    delivery: { ...use, materialVersion: 1, requestId: randomUUID() },
  };
}

describe('a secret that a person takes back from one Worker', () => {
  it.each(['runtime-file', 'runtime-env'] as const)(
    'stops the Worker that got it as %s, and the next Worker gets it again',
    async (path) => {
      const { core, host, task, revocation } = await workerAtWork(path);
      const { workspaceId, owner } = seed.team;
      const { useId } = revocation;
      const emptyHolders = { turns: [], hiddenCount: 0, complete: true };
      const turnHolder = {
        turns: [{ threadId: task.threadId, turnId: task.turnId }],
        hiddenCount: 0,
        complete: true,
      };
      expect(ok(await call(core, 'vault.binding-revoke', revocation))).toEqual({
        useId,
        state: 'removed',
        fenceRef: null,
        stoppedTurns: turnHolder,
        stillMayHave: emptyHolders,
      });
      expect(await countOpenSandboxes(core, seed)).toBe(0);
      expect(await endOfTask(core, host, task, owner)).toMatchObject({
        status: 'interrupted',
        error: { code: 'credential_withdrawn' },
      });
      expect(await deliveredUsesOf(core)).toMatchObject([{ useId, holderEndProof: 'release' }]);
      expect(await auditOf(core, 'vault.binding-revoke')).toEqual([['succeeded', REMOVED]]);
      expect(await auditOf(core, 'vault.holders-stopped')).toContainEqual([
        'succeeded',
        expect.stringContaining('1 stopped, 0 remaining'),
      ]);
      // The same request again asks for the same proof.
      expect(ok(await call(core, 'vault.binding-revoke', revocation))).toEqual({
        useId,
        state: 'removed',
        fenceRef: null,
        stoppedTurns: emptyHolders,
        stillMayHave: emptyHolders,
      });

      host.worker = completeTurn;
      const next = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
      const afterUses = await deliveredUsesOf(core);
      expect(afterUses.some((entry) => entry.useId !== useId)).toBe(true);
    },
    120_000
  );

  it('is named by the use that counts, also after the Worker is stopped', async () => {
    const { core, task, revocation } = await workerAtWork();
    const { referenceId } = secrets.get('runtime-file')!;
    ok(await call(core, 'vault.secret-rotate', { referenceId, material: `${SECRET}-rotated` }));
    const replacement = { ...revocation, materialVersion: 2, requestId: randomUUID() };
    const { useId: nextUseId } = ok(await call(core, 'vault.binding-replace', replacement));
    const current = { ...revocation, useId: nextUseId };
    const refusesTheEarlierOne = async () => {
      const refused = await call(core, 'vault.binding-revoke', revocation);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('credential_binding_changed');
    };
    await refusesTheEarlierOne();
    const emptyHolders = { turns: [], hiddenCount: 0, complete: true };
    expect(ok(await call(core, 'vault.binding-revoke', current))).toEqual({
      useId: nextUseId,
      state: 'removed',
      fenceRef: null,
      stoppedTurns: {
        turns: [{ threadId: task.threadId, turnId: task.turnId }],
        hiddenCount: 0,
        complete: true,
      },
      stillMayHave: emptyHolders,
    });
    await refusesTheEarlierOne();
    expect(ok(await call(core, 'vault.binding-revoke', current))).toEqual({
      useId: nextUseId,
      state: 'removed',
      fenceRef: null,
      stoppedTurns: emptyHolders,
      stillMayHave: emptyHolders,
    });
  }, 120_000);

  it('is not said to be gone while nobody proved that the Worker is stopped', async () => {
    const { core, host, task, revocation } = await workerAtWork();
    await host.disconnect();
    const unproved = ok(await call(core, 'vault.binding-revoke', revocation));
    expect(unproved).toEqual({
      useId: revocation.useId,
      state: 'stopping',
      fenceRef: null,
      stoppedTurns: { turns: [], hiddenCount: 0, complete: true },
      stillMayHave: {
        turns: [{ threadId: task.threadId, turnId: task.turnId }],
        hiddenCount: 0,
        complete: true,
      },
    });
    expect(await countOpenSandboxes(core, seed)).toBe(1);
    await host.connect();
    await expect
      .poll(async () => ok(await call(core, 'vault.binding-revoke', revocation)).state, PATIENCE)
      .toBe('removed');
    expect(await countOpenSandboxes(core, seed)).toBe(0);
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('interrupted');
  }, 120_000);

  it('stays with the Worker when the request names something else, or nobody may ask for it', async () => {
    const { core, host, task, revocation, complete } = await workerAtWork();
    const wrong = [
      { ...revocation, bindingThreadId: `thread_${randomUUID()}` },
      { ...revocation, useId: allocateEntityId('vu') },
    ];
    for (const input of wrong)
      expect((await call(core, 'vault.binding-revoke', input)).status, JSON.stringify(input)).toBe(
        404
      );
    const { workspaceId } = seed.team;
    const unknown = await core.call('vault.binding-revoke', { workspaceId, ...revocation });
    expect(unknown.status).toBe(401);
    expect(await deliveredUsesOf(core)).toMatchObject([
      { useId: revocation.useId, holderEndedAt: null },
    ]);
    complete();
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
  });

  it('stays with the Worker when the saved Policy wants a check that cannot run', async () => {
    const { workspaceId, administrator, owner } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    await arrangeMissingCheck(dataRoot, administrator.userId, {
      ...{ workspaceId, operation: 'vault.binding-revoke', right: 'vault.use' },
    });
    const team = { ...seed.team, dataRoot };
    const { core, host, task, revocation, complete } = await workerAtWork('runtime-file', {
      ...seed,
      team,
    });
    expect((await call(core, 'vault.binding-revoke', revocation)).status).toBe(403);
    expect(await deliveredUsesOf(core)).toMatchObject([
      { useId: revocation.useId, holderEndedAt: null },
    ]);
    complete();
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  });

  it('is withdrawn with its grant when a credential program asks for it, because the Worker goes on', async () => {
    const { core, host } = await openWorkersWithSecrets(seed, [
      {
        id: 'git',
        material: JSON.stringify({ username: 'the-build-user', password: SECRET }),
        way: {
          ...{ visibility: 'runtime-token', consumer: 'credential-helper' },
          helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
        },
      },
    ]);
    const { workspaceId, owner } = seed.team;
    host.worker = async (turn) => {
      await turn.start();
      const reply = await turn.control('credential-helper', {
        lineage: turn.lineage,
        declarationId: 'git',
        request: {
          protocol: 'git',
          operation: 'get',
          attributes: { protocol: 'https', host: 'git.example.test' },
        },
      });
      expect(reply.status).toBe(200);
      turn.say('The work is done.');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    await workerTurn(host, task);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    const [{ useId }] = (await deliveredUsesOf(core)) as [{ useId: string }];
    const refused = await call(core, 'vault.binding-revoke', {
      bindingThreadId: task.threadId,
      useId,
      requestId: randomUUID(),
    });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('vault.grant-revoke');
  });
});

describe('the proof that a Worker got a secret', () => {
  it('is the delivery proof of the file, and asking for it gives the Worker nothing', async () => {
    const { core, host, task, delivery, complete } = await workerAtWork();
    const { useId } = delivery;
    expect(ok(await call(core, 'vault.binding-deliver', delivery))).toMatchObject({
      ...{ useId, materialVersion: 1, access: 'read-only' },
      realizedProtection: expect.any(Object),
    });
    expect(await deliveredUsesOf(core)).toHaveLength(1);
    expect(host.unprovedSecretFiles).toBe(0);
    complete();
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
  });

  it('is refused when that delivery did not happen, and the answer says how a Worker gets a secret', async () => {
    const { core, delivery, revocation } = await workerAtWork();
    const other = { ...delivery, bindingThreadId: `thread_${randomUUID()}` };
    expect((await call(core, 'vault.binding-deliver', other)).status).toBe(404);
    expect(
      (await call(core, 'vault.binding-deliver', { ...delivery, useId: allocateEntityId('vu') }))
        .status
    ).toBe(404);
    const wrongVersion = await call(core, 'vault.binding-deliver', {
      ...delivery,
      materialVersion: 2,
    });
    expect(wrongVersion.status).toBe(409);
    expect(wrongVersion.body.message).toMatch(/when it starts the Worker.*vault\.binding-replace/);
    ok(await call(core, 'vault.binding-revoke', revocation));
    expect((await call(core, 'vault.binding-deliver', delivery)).status).toBe(409);
  });

  it('is not asked for here when the Worker got the secret in its environment', async () => {
    const { core, delivery } = await workerAtWork('runtime-env');
    const refused = await call(core, 'vault.binding-deliver', delivery);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain('vault.use-list');
  });
});
