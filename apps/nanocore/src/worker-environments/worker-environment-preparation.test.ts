// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import {
  disposeCores,
  ok,
  openSession,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import {
  configureHost,
  enrollHost,
  eventually,
  OutsideHost,
  preparationOfTheImage,
} from '../test-support/outside-host.js';

afterAll(disposeCores);

const interruptedMessage =
  'The Host could not finish preparing the Worker image. The Worker environment was not changed. Check that the Host is connected, then start the preparation again.';

function imageFailureLog(output: string) {
  const records =
    output.match(/^worker_environment_image_preparation_failed \{[\s\S]*?^\}/gm) ?? [];
  expect(records).toHaveLength(1);
  return records[0];
}

async function preparation(env: Record<string, string> = {}) {
  const { administrator, dataRoot } = await seedTeam();
  const { session } = administrator;
  const host = new OutsideHost(await configureHost(dataRoot));
  const core = await startCore({ dataRoot, mode: 'server', identified: true, env });
  await enrollHost(core, administrator);
  await host.connect();
  const input = await preparationOfTheImage(core, administrator);
  const prepare = async (requestId = randomUUID()) => {
    const response = await core.call('worker-environment.prepare', input, session, requestId);
    expect(response.status).toBe(202);
    return { ...ok(response), threadId: input.administrationThreadId };
  };
  const read = async (turn: Awaited<ReturnType<typeof prepare>>) =>
    ok(await core.call('turn.read', turn, session));
  const finished = (turn: Awaited<ReturnType<typeof prepare>>) =>
    eventually(
      'image preparation closeout',
      async () => {
        const answer = await read(turn);
        return answer.preparation?.state === 'pending' ? undefined : answer;
      },
      host
    );
  return { administrator, core, host, prepare, read, finished, session };
}

it('keeps the candidate when the Host goes away during image acquisition (A-PRT-114, A-PRT-115)', async () => {
  const { core, host, prepare, read, finished, session } = await preparation();
  host.answersImages = false;
  const requestId = randomUUID();
  const first = await prepare(requestId);
  await eventually(
    'the Host receives the image request',
    async () => host.openImages > 0 || undefined,
    host
  );
  await host.disconnect();
  await expect
    .poll(async () => (await read(first)).preparation.state, {
      timeout: 90_000,
      interval: 1000,
    })
    .toBe('recovery-required');
  const lost = await read(first);
  expect(lost.preparation.state).toBe('recovery-required');
  expect(lost.preparation.authoredCandidate).toBeDefined();
  expect(await prepare(requestId)).toEqual(first);

  const next = await prepare();
  expect(next.turnId).not.toBe(first.turnId);
  expect((await read(next)).preparation.state).toBe('pending');
  host.answersImages = true;
  await host.restart();
  expect((await finished(next)).preparation.state).toBe('resolved');

  // Recovery can inspect a local digest, but cannot ask the Host for another pull or build.
  let pulls = 0;
  host.beforeReport = async (status) => {
    const request = host.desiredObjects.find(({ id }) => id === status.id);
    if (request?.kind !== 'image') return;
    const { spec } = request;
    if (
      spec.operation === 'build' ||
      (spec.operation === 'acquire' && !spec.imageReference.startsWith('sha256:'))
    )
      pulls += 1;
  };
  const recovery = await core.call(
    'worker-environment.recover',
    {
      administrationThreadId: first.threadId,
      recoverFrom: lost.preparation.authoredCandidate,
    },
    session
  );
  expect(recovery.status).toBe(200);
  expect(pulls).toBe(0);
  expect(recovery.body.authoredCandidate).toEqual(lost.preparation.authoredCandidate);
  expect(imageFailureLog(core.output())).toContain('recovery_required');
  expect(lost.status).toBe('failed');
  expect(lost.error).toMatchObject({
    code: 'recovery_required',
    message: interruptedMessage,
    presentation: { class: 'unknown-outcome', summary: interruptedMessage },
  });
}, 180_000);

it('keeps the candidate when the Host stops answering during inspection (A-PRT-114)', async () => {
  // Only this Core uses a shorter deadline for what is left of the five-minute image wait.
  const clock = `const timeout = AbortSignal.timeout;
    AbortSignal.timeout = ms => timeout(ms > 290000 && ms <= 300000 ? 5000 : ms);`;
  const { host, prepare, finished } = await preparation({
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(clock)}`,
  });
  // Let acquisition and the local digest lookup finish before holding the inspection.
  let acquired = 0;
  host.beforeReport = async (status) => {
    if (status.kind !== 'image' || status.phase !== 'succeeded') return;
    acquired += 1;
    if (acquired === 2) host.answersImages = false;
  };
  const turn = await prepare();
  await eventually(
    'the inspection request',
    async () =>
      host.desiredObjects.some(
        (object) =>
          object.kind === 'image' && object.spec.operation === 'inspect' && object.want === 'run'
      ) || undefined,
    host
  );
  await host.disconnect();
  const interrupted = await finished(turn);
  expect(interrupted.preparation.state).toBe('recovery-required');
  expect(interrupted.preparation.authoredCandidate).toBeDefined();
  expect(interrupted.error).toMatchObject({
    code: 'recovery_required',
    message: interruptedMessage,
    presentation: { class: 'unknown-outcome', summary: interruptedMessage },
  });
}, 90_000);

it('ends when the person stops it, and changes nothing when the person stops it after its end', async () => {
  // A-PRT-27, A-PRT-41
  const { core, host, prepare, read, finished, session } = await preparation();
  host.answersImages = false;
  const turn = await prepare();
  await eventually('the image request', async () => host.openImages > 0 || undefined, host);
  ok(await core.call('turn.interrupt', turn, session));
  await expect
    .poll(async () => (await read(turn)).status, { timeout: 20_000 })
    .toMatch(/^(cancelled|interrupted)$/);
  expect((await read(turn)).preparation.state).toBe('recovery-required');

  host.answersImages = true;
  const next = await prepare();
  const ended = await finished(next);
  expect(ended.preparation.state).toBe('resolved');
  expect(await core.call('turn.interrupt', next, session)).toMatchObject({
    status: 409,
    body: { code: 'turn_not_interruptible' },
  });
  expect(await read(next)).toEqual(ended);
}, 120_000);

it.each([
  ['is no administrator any more', 'failed', 'effect_failed'],
  ['signed out', 'recovery-required', 'recovery_required'],
] as const)(
  'asks for no inspection when the person who started it %s, and says %s',
  async (change, state, code) => {
    // A-PRT-114, A-PRT-116
    const { administrator, core, host } = await preparation();
    const helper = await openSession(core, 'helper', 'sign-up');
    const becomeAdministrator = async () => {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const grant = { scope: 'server-admin', ownerUserId: helper.userId, expiresAt };
      return ok(await core.call('token.create', grant, administrator.session)).record
        .tokenId as string;
    };
    const id = await becomeAdministrator();
    const input = await preparationOfTheImage(core, helper);

    // The Host has fetched the image, and holds the lookup.
    let fetchedId: string | undefined;
    host.beforeReport = async (status) => {
      if (status.kind !== 'image' || status.phase !== 'succeeded' || fetchedId) return;
      fetchedId = status.id;
      host.answersImages = false;
    };
    const { workspaceId, turnId } = ok(
      await core.call('worker-environment.prepare', input, helper.session, randomUUID())
    );
    const turn = { workspaceId, threadId: input.administrationThreadId, turnId };
    const operations = () =>
      host.desiredObjects.flatMap((object) =>
        object.kind === 'image' && object.want === 'run' ? [object.spec.operation] : []
      );
    await eventually(
      'the lookup',
      async () =>
        (fetchedId !== undefined &&
          host.desiredObjects.some(
            (object) =>
              object.kind === 'image' &&
              object.id !== fetchedId &&
              object.want === 'run' &&
              object.spec.operation === 'acquire' &&
              object.spec.imageReference.startsWith('sha256:')
          )) ||
        undefined,
      host
    );

    let { session } = helper;
    if (change === 'signed out') {
      const headers = { 'content-type': 'application/json', origin: WEB_ORIGIN };
      const signOut = { method: 'POST', headers, body: '{}' };
      expect((await core.request('/api/auth/sign-out', signOut, session)).status).toBe(200);
      ({ session } = await openSession(core, 'helper'));
    } else {
      ok(await core.call('credential.revoke', { kind: 'access-token', id }, administrator.session));
    }
    let isInspected = false;
    host.beforeReport = async () => {
      isInspected ||= operations().includes('inspect');
    };
    host.answersImages = true;
    await eventually(
      'the end of the preparation',
      async () => ok(await core.call('turn.read', turn, session)).status !== 'running' || undefined,
      host
    );
    if (change === 'is no administrator any more') await becomeAdministrator();
    const ended = ok(await core.call('turn.read', turn, session));
    expect(ended).toMatchObject({ status: 'failed', preparation: { state }, error: { code } });
    expect(isInspected).toBe(false);
  },
  120_000
);

it.each([
  ['acquire', 'private-host-detail', 'unrecognized'],
  ['inspect', 'private-host-detail', 'unrecognized'],
  ['acquire', 'image.acquire digest mismatch', 'image.acquire digest mismatch'],
  ['acquire', 'image index has no host platform', 'image index has no host platform'],
  ['lookup', 'image.acquire digest mismatch', 'image.acquire digest mismatch'],
  ['inspect', 'image.inspect numeric user invalid', 'image.inspect numeric user invalid'],
  ['inspect', 'image.inspect numeric user invalid: private-host-detail', 'unrecognized'],
] as const)(
  'explains a settled image %s refusal without Host text (A-PRT-114) [%#]',
  async (step, cause, reason) => {
    const { core, host, prepare, finished } = await preparation();
    let objectId = '';
    let refused = false;
    host.beforeReport = async (status) => {
      if (refused || status.kind !== 'image' || status.phase !== 'succeeded') return;
      if (step === 'lookup') {
        const request = host.desiredObjects.find(({ id }) => id === status.id);
        if (
          request?.kind !== 'image' ||
          request.spec.operation !== 'acquire' ||
          !request.spec.imageReference.startsWith('sha256:')
        )
          return;
      }
      if (step === 'inspect' && !('storageLayout' in status.result)) return;
      refused = true;
      objectId = status.id;
      Reflect.deleteProperty(status, 'result');
      Object.assign(status, { phase: 'failed', residue: 'none', cause });
    };
    const first = await prepare();
    const failed = await finished(first);
    expect(refused).toBe(true);
    const next = await prepare();
    expect(next.turnId).not.toBe(first.turnId);
    expect((await finished(next)).preparation.state).toBe('resolved');
    const message =
      'The Host could not finish preparing the Worker image. The Worker environment was not changed. Check that the Host is connected and that the image settings are right, then start the preparation again.';
    expect(failed.status).toBe('failed');
    expect(failed.preparation.state).toBe('failed');
    expect(failed.error).toMatchObject({
      code: 'worker_preparation_failed',
      message,
      presentation: { class: 'system', summary: message },
    });
    expect(JSON.stringify(failed)).not.toContain(cause);
    const record = imageFailureLog(core.output());
    expect(record).toContain(first.workspaceId);
    expect(record).toContain(first.turnId);
    expect(record).toContain('worker_preparation_failed');
    expect(record).toContain(objectId);
    expect(record).toContain(reason);
    expect(record).not.toContain('private-host-detail');
  },
  120_000
);
