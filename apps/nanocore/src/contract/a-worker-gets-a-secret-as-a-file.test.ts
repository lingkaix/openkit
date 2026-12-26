// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeMissingCheck } from '../test-support/conversation-policy.js';
import { type Core, copyRoot, disposeCores, ok, type Reply } from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  openWorkersWithSecret,
  openWorkersWithSecrets,
  SECRET_FILE,
  type StoredSecret,
  storeSecret,
  WORKER_ARCHIVE,
  withdrawSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';

/*
 * A Worker can get a stored secret as a file in its Sandbox, and a person can give it the rotated
 * secret in the same file while it works. The anchors are A-VLT-3, A-VLT-9 to A-VLT-13, A-VLT-17,
 * A-VLT-18 and A-VLT-20 in docs/core/vault.md.
 */

const SECRET = 'value-of-the-stored-file-31ab';
const ROTATED = 'value-after-the-rotation-91d3';
const PATIENCE = { timeout: 45_000, interval: 100 };

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET, 'runtime-file');
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const asAdministrator = (
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>> & { readonly requestId?: string }
): Promise<Reply> => {
  const { workspaceId, administrator } = seed.team;
  return core.call(
    operation,
    { workspaceId, ...input },
    administrator.session,
    input.requestId ?? randomUUID()
  );
};
const plansOf = async (core: Core) =>
  ok(await asAdministrator(core, 'vault.injection-plan-list', {})).items;
const receiptsOf = async (core: Core) =>
  ok(await asAdministrator(core, 'vault.injection-receipt-list', {})).items;
const replacementsIn = async (core: Core) =>
  ok(await asAdministrator(core, 'audit.workspace-list', {}))
    .auditEvents.filter(({ action }: { action: string }) => action === 'vault.binding-replace')
    .map(({ outcome, summary }: { outcome: string; summary: string }) => [outcome, summary]);
const rotate = (core: Core) =>
  asAdministrator(core, 'vault.secret-rotate', {
    referenceId: secret.referenceId,
    material: ROTATED,
  });

/** A Worker at work with its secret file, and the request that gives it the rotated secret. */
async function workerAtWork(from: WorkerSeed = seed) {
  const worker = await workerWithSecretAtWork(from, secret);
  const { core, host, task } = worker;
  const [turn] = host.turns as [WorkerTurn];
  const [{ planId }] = await plansOf(core);
  const [{ receiptId }] = await receiptsOf(core);
  const request = {
    ...{ bindingThreadId: task.threadId, planId, expectedReceiptId: receiptId },
    ...{ materialVersion: 2, requestId: randomUUID() },
  };
  return { ...worker, turn, request };
}

describe('a stored secret that a Worker needs as a file', () => {
  it('is in the file before the Worker starts, and nowhere else', async () => {
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner } = seed.team;
    let inFileAtStart: string | undefined;
    host.worker = async (turn) => {
      inFileAtStart = turn.place.secretFiles.get(SECRET_FILE);
      await completeTurn(turn);
    };
    const task = await startTask(core, workspaceId, owner);
    const turn = await workerTurn(host, task);
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    expect(inFileAtStart).toBe(SECRET);

    const { spec, session, files } = turn.place;
    for (const given of [turn.package, turn.input, spec, session, [...files.values()].map(String)])
      expect(JSON.stringify(given)).not.toContain(SECRET);
    expect(core.output()).not.toContain(SECRET);
    // The Host looks for the value before Core takes any file of this Worker.
    expect(host.checks.map(({ runtimeEnv }) => runtimeEnv)).toEqual([[SECRET], [SECRET]]);

    const [plan] = await plansOf(core);
    expect(plan).toMatchObject({
      ...{ grantId: secret.grantId, injectionVisibility: 'runtime-file' },
      ...{ targetPath: SECRET_FILE, targetEnvVarName: null },
    });
    expect(await receiptsOf(core)).toMatchObject([
      {
        ...{ planId: plan.planId, grantId: secret.grantId, exposureClass: 'guest-direct-bytes' },
        ...{ launchId: turn.lineage.launchId, revocationStatus: 'active' },
      },
    ]);
  });

  it('keeps the Worker from starting when the Host does not prove the file, and leaves no receipt', async () => {
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner } = seed.team;
    host.provesSecretFiles = false;
    const task = await startTask(core, workspaceId, owner);
    await expect.poll(() => host.unprovedSecretFiles, PATIENCE).toBe(1);
    ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'));
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    expect(await countOpenSandboxes(core, seed)).toBe(0);
    expect(host.turns).toEqual([]);
    expect(await receiptsOf(core)).toEqual([]);
  });

  it('keeps the Worker from starting when its grant ended', async () => {
    const { core, host } = await openWorkersWithSecret(seed, secret);
    ok(await withdrawSecret(core, seed, secret, 'vault.grant-revoke'));
    const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
    expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('no current grant gives it') },
    });
    expect(host.given).toEqual([]);
  });

  it('stops the Worker on emergency revocation while ordinary revocation leaves it running and names it', async () => {
    // Ordinary grant and secret revocations stop no Worker and name the holder in keptByTurns.
    for (const operation of ['vault.grant-revoke', 'vault.secret-revoke'] as const) {
      const { core, host, task, complete } = await workerAtWork();
      const result = ok(await withdrawSecret(core, seed, secret, operation));
      expect(result.keptByTurns).toEqual({
        turns: [{ threadId: task.threadId, turnId: task.turnId }],
        hiddenCount: 0,
        complete: true,
      });
      if (operation === 'vault.secret-revoke') {
        expect(result.storedValueErased).toBe(true);
        expect(result.providerRevocationUrl).toBe('https://github.com/settings/tokens');
      }
      expect(await countOpenSandboxes(core, seed)).toBe(1);
      complete();
      expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
        status: 'completed',
      });
    }

    // Emergency secret revocation stops the running Worker and reports empty stillMayHave.
    const { core, host, task } = await workerAtWork();
    const emergency = ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'));
    expect(emergency.storedValueErased).toBe(true);
    expect(emergency.stoppedTurns).toEqual({
      turns: [{ threadId: task.threadId, turnId: task.turnId }],
      hiddenCount: 0,
      complete: true,
    });
    expect(emergency.stillMayHave).toEqual({
      turns: [],
      hiddenCount: 0,
      complete: true,
    });
    expect(await countOpenSandboxes(core, seed)).toBe(0);
    expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
      status: 'interrupted',
      error: { code: 'credential_withdrawn' },
    });
  }, 180_000);
});

describe('a rotated secret for a Worker that has the earlier one in a file', () => {
  it('goes into the same file, under a receipt that takes the place of the earlier one', async () => {
    const { core, host, task, turn, request, complete } = await workerAtWork();
    ok(await rotate(core));
    expect(turn.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);
    const proof = ok(await asAdministrator(core, 'vault.binding-replace', request));
    expect(await replacementsIn(core)).toEqual([
      ['succeeded', 'A running Worker got the current version of a secret in its file.'],
    ]);
    expect(proof).toMatchObject({ planId: request.planId, materialVersion: 2 });
    expect(turn.place.secretFiles.get(SECRET_FILE)).toBe(ROTATED);
    expect(
      (await receiptsOf(core))
        .map(({ receiptId, revocationStatus }: Record<string, string>) => [
          receiptId,
          revocationStatus,
        ])
        .sort()
    ).toEqual(
      [
        [request.expectedReceiptId, 'revoked'],
        [proof.receiptId, 'active'],
      ].sort()
    );
    // The same request again changes nothing, and neither does one that names the earlier receipt.
    for (const again of [request, { ...request, requestId: randomUUID() }])
      expect((await asAdministrator(core, 'vault.binding-replace', again)).status).toBe(409);

    // The Worker can have put either value into its files.
    complete();
    expect((await endOfTask(core, host, task, seed.team.owner)).status).toBe('completed');
    expect(host.checks.at(-1)?.runtimeEnv).toEqual([SECRET, ROTATED]);
    expect(core.output()).not.toContain(ROTATED);
  });

  it('is refused when it is not a newer current one, for another conversation, and without a caller', async () => {
    const { core, turn, request, complete } = await workerAtWork();
    const { workspaceId } = seed.team;
    const refused = [
      // The Worker has this version already.
      { ...request, materialVersion: 1 },
      // Nobody rotated the secret yet.
      request,
      { ...request, bindingThreadId: `thread_${randomUUID()}` },
      { ...request, planId: 'plan_unknown' },
      { ...request, expectedReceiptId: 'receipt_unknown' },
    ];
    for (const input of refused) {
      const { status } = await asAdministrator(core, 'vault.binding-replace', input);
      expect([404, 409], JSON.stringify(input)).toContain(status);
    }
    ok(await rotate(core));
    ok(await withdrawSecret(core, seed, secret, 'vault.secret-emergency-revoke'));
    // The emergency withdrawal stopped the Worker, so nobody has the file any more.
    const late = await asAdministrator(core, 'vault.binding-replace', request);
    expect(late.status).toBe(404);
    expect(turn.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);
    expect((await core.call('vault.binding-replace', { workspaceId, ...request })).status).toBe(
      401
    );
    complete();
  });

  it('is refused when the saved Policy wants a check that cannot run', async () => {
    const { workspaceId, administrator } = seed.team;
    const dataRoot = await copyRoot(seed.team.dataRoot);
    await arrangeMissingCheck(dataRoot, administrator.userId, {
      ...{ workspaceId, operation: 'vault.binding-replace', right: 'vault.use' },
    });
    const { core, turn, request, complete } = await workerAtWork({
      ...seed,
      team: { ...seed.team, dataRoot },
    });
    ok(await rotate(core));
    expect((await asAdministrator(core, 'vault.binding-replace', request)).status).toBe(403);
    expect(turn.place.secretFiles.get(SECRET_FILE)).toBe(SECRET);
    complete();
  });

  it('goes into two files with one request, and each file keeps a receipt of its own', async () => {
    const paths = [SECRET_FILE, `${SECRET_FILE}-2`];
    const opened = await openWorkersWithSecrets(
      seed,
      paths.map((targetPath, index) => ({
        ...{ id: `file-${index}`, material: `${SECRET}-${index}` },
        way: { visibility: 'runtime-file', targetPath },
      }))
    );
    const { core, host, stored } = opened;
    let complete = () => {};
    const completed = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const { workspaceId, owner } = seed.team;
    const started = new Promise<WorkerTurn>((resolve) => {
      host.worker = async (turn) => {
        await turn.start();
        resolve(turn);
        await completed;
        host.leave(turn, WORKER_ARCHIVE);
        accepted(await turn.finish());
      };
    });
    const task = await startTask(core, workspaceId, owner);
    const { place } = await started;
    for (const { referenceId } of stored.values())
      ok(await asAdministrator(core, 'vault.secret-rotate', { referenceId, material: ROTATED }));
    const before = await receiptsOf(core);
    const requestId = randomUUID();
    const answers = await Promise.all(
      before.map(({ planId, receiptId: expectedReceiptId }: Record<string, string>) =>
        asAdministrator(core, 'vault.binding-replace', {
          ...{ bindingThreadId: task.threadId, planId, expectedReceiptId },
          ...{ materialVersion: 2, requestId },
        })
      )
    );
    const given = answers.map((answer) => ok(answer).receiptId);
    expect(new Set(given).size).toBe(2);
    expect(paths.map((path) => place.secretFiles.get(path))).toEqual([ROTATED, ROTATED]);
    const active = (await receiptsOf(core)).filter(
      ({ revocationStatus }: Record<string, string>) => revocationStatus === 'active'
    );
    expect(active.map(({ receiptId }: Record<string, string>) => receiptId).sort()).toEqual(
      given.sort()
    );
    complete();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  }, 120_000);

  it('ends the Worker when nobody knows whether it is there, and then no receipt counts', async () => {
    const { core, host, task, request } = await workerAtWork();
    ok(await rotate(core));
    host.provesSecretFiles = false;
    // Nobody confirms the end of the Worker yet, so nothing may say that it stopped.
    host.stops = false;
    const unknown = await asAdministrator(core, 'vault.binding-replace', request);
    expect(unknown.status).toBe(409);
    expect(unknown.body).toMatchObject({
      code: 'recovery_required',
      message: expect.stringMatching(/does not know/),
    });
    expect(await receiptsOf(core)).toMatchObject([
      { receiptId: request.expectedReceiptId, revocationStatus: 'stale-session' },
    ]);
    expect(await replacementsIn(core)).toEqual([
      ['unknown', 'Nobody knows whether a running Worker got a new version of a secret.'],
    ]);
    host.stops = true;
    expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
      status: 'interrupted',
      error: {
        code: 'credential_replacement_unknown',
        message: expect.stringContaining('does not know whether'),
      },
    });
    await expect.poll(() => countOpenSandboxes(core, seed), PATIENCE).toBe(0);
  }, 120_000);

  it('keeps delivering and rotating a Workspace secret when the author of a Workspace Policy restriction leaves', async () => {
    // A-POL-93, A-VLT-9
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner, member } = seed.team;
    const restricted = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Member restricted thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    await restrictThread(core, workspaceId, member, {
      target: restricted,
      readers: [owner, member],
    });
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const { revision } = items.find((entry: { userId: string }) => entry.userId === member.userId);
    ok(
      await core.call(
        'workspace.member-remove',
        { workspaceId, targetUserId: member.userId, expectedRevision: revision },
        owner.session
      )
    );

    let inFileAtStart: string | undefined;
    let complete = () => {};
    const done = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const started = new Promise<WorkerTurn>((resolve) => {
      host.worker = async (turn) => {
        await turn.start();
        inFileAtStart = turn.place.secretFiles.get(SECRET_FILE);
        resolve(turn);
        await done;
        host.leave(turn, WORKER_ARCHIVE);
        accepted(await turn.finish());
      };
    });
    const task = await startTask(core, workspaceId, owner);
    const turn = await started;
    expect(inFileAtStart).toBe(SECRET);

    ok(await rotate(core));
    const [{ planId }] = await plansOf(core);
    const [{ receiptId }] = await receiptsOf(core);
    ok(
      await asAdministrator(core, 'vault.binding-replace', {
        bindingThreadId: task.threadId,
        planId,
        expectedReceiptId: receiptId,
        materialVersion: 2,
        requestId: randomUUID(),
      })
    );
    expect(turn.place.secretFiles.get(SECRET_FILE)).toBe(ROTATED);
    complete();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  }, 120_000);
});
