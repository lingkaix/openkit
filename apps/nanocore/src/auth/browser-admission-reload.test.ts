import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { createApp } from '../test-support/app.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { createBetterAuth } from './better-auth.js';
import { ensureServerBootstrapToken } from './bootstrap-token.js';

// #894. Browser and SDK admission share one published configuration for the request.
const first = 'https://first.example.test';
const second = 'https://second.example.test';
const consoleOrigin = 'https://console.example.test';
const initial = {
  schemaVersion: 1,
  server: { publicBaseUrl: first, cors: { origins: [consoleOrigin] } },
  auth: { signup: { enabled: true }, trustedProxyHops: 0 },
};
const changed = {
  schemaVersion: 1,
  server: { publicBaseUrl: second },
  auth: { signup: { enabled: false }, trustedProxyHops: 2 },
};
function person() {
  return { name: 'Test', email: [randomUUID(), 'example.test'].join('@'), password: randomUUID() };
}

async function fixture(override?: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'browser-policy-'));
  mkdirSync(join(dataRoot, 'config'));
  writeFileSync(join(dataRoot, 'config/server.jsonc'), JSON.stringify(initial));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  await runtimeConfigManager.bindNativePolicyPublication(coreDb);
  const current = () => runtimeConfigManager.current().openKitConfig;
  const auth = createBetterAuth(coreDb, {
    mode: 'server',
    env: { BETTER_AUTH_SECRET: randomUUID(), BETTER_AUTH_URL: override },
    openKitConfig: current(),
    currentOpenKitConfig: current,
  });
  const app = createApp({ dataRoot, coreDb, mode: 'server', auth, runtimeConfigManager });
  const send = (request: Request, peer = '127.0.0.1') =>
    app.fetch(request, { incoming: { socket: { remoteAddress: peer } } });
  const call = (operation: string, input: unknown, bearer?: string) =>
    send(
      new Request(first + '/api/app/operations/' + operation, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
        },
        body: JSON.stringify(input),
      })
    );
  const owner = person();
  const boot = await call('bootstrap.consume', {
    ownerUserId: allocateEntityId('usr'),
    displayName: owner.name,
    email: owner.email,
    password: owner.password,
    token: ensureServerBootstrapToken(coreDb)!.token,
    tokenExpiresAt: '2099-01-01T00:00:00.000Z',
  });
  expect(boot.status).toBe(201);
  const { token } = await boot.json();
  const id = 'server.jsonc';
  const revision = async () =>
    (await (await call('runtime.file-read', { id }, token)).json()).file.revision;
  const validate = (candidate: unknown) =>
    call('runtime.validate', { files: [{ id, content: JSON.stringify(candidate) }] }, token);
  const save = (candidate: unknown, expectedRevision: string) =>
    call(
      'runtime.file-update',
      { id, kind: 'server', expectedRevision, content: JSON.stringify(candidate) },
      token
    );
  const reload = async (mode: 'strict' | 'safe') => {
    const response = await call('runtime.reload', { mode }, token);
    expect(response.status).toBe(200);
    return response.json();
  };
  const publish = async (candidate: unknown) => {
    const preview = await validate(candidate);
    expect(preview.status).toBe(200);
    expect((await preview.json()).valid).toBe(true);
    expect((await save(candidate, await revision())).status).toBe(200);
    const { plan } = await reload('strict');
    expect(plan.requiresRestart).toEqual([]);
    if (candidate === changed) {
      expect(plan.applied).toEqual(
        expect.arrayContaining(
          [
            'server.cors.origins',
            'server.publicBaseUrl',
            'auth.trustedProxyHops',
            'auth.signup.enabled',
          ].map((path) => expect.objectContaining({ path }))
        )
      );
    }
  };
  const health = (origin: string) =>
    send(new Request(first + '/api/health', { headers: { origin } }));
  const signup = (origin: string) =>
    send(
      new Request(origin + '/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify(person()),
      })
    );
  return { send, auth, health, signup, publish, validate, save, revision, reload };
}

function heldRequest(path: string, input: unknown) {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    duplex: 'half',
    headers: { 'content-type': 'application/json', origin: consoleOrigin, cookie: '' },
    body: new ReadableStream(
      {
        async pull(controller) {
          reading.resolve();
          await release.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(input)));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    ),
  };
  return { reading, release, request: new Request(first + path, init) };
}

it('holds origin and signup admission through a pending body while later requests use the published policy', async () => {
  const f = await fixture();
  const { reading, release, request } = heldRequest('/api/auth/sign-up/email', person());
  const pending = Promise.resolve(f.send(request));
  try {
    expect(
      await Promise.race([reading.promise.then(() => 'reading'), pending.then((r) => r.status)])
    ).toBe('reading');
    await f.publish(changed);
    for (const origin of [first, consoleOrigin, second + '.invalid']) {
      expect((await f.health(origin)).status).toBe(403);
    }
    expect((await f.health(second)).headers.get('access-control-allow-origin')).toBe(second);
    const refused = await f.signup(second);
    expect(refused.status).toBe(400);
    expect((await refused.json()).code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
    await expect(f.auth.api.signUpEmail({ body: person() })).rejects.toMatchObject({
      body: { code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' },
    });
  } finally {
    release.resolve();
    await pending;
  }
  const response = await pending;
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(consoleOrigin);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  expect(Boolean(cookie)).toBe(true);
  await f.publish(initial);
  expect((await f.signup(first)).status).toBe(200);
  const session = await f.auth.api.getSession({ headers: new Headers({ cookie: cookie! }) });
  expect(Boolean(session?.user)).toBe(true);
});

it('keeps the explicit authentication URL and the published policy across invalid drafts and stale updates', async () => {
  const override = 'https://auth.example.test';
  const f = await fixture(override);
  const stale = await f.revision();
  await f.publish(changed);
  expect((await f.save(initial, stale)).status).toBe(409);
  for (const candidate of [
    { ...initial, server: { publicBaseUrl: second + '/path' } },
    { ...initial, server: { cors: { origins: ['*'] } } },
    { ...initial, auth: { trustedProxyHops: -1 } },
  ]) {
    const validation = await f.validate(candidate);
    expect((await validation.json()).valid).toBe(false);
  }
  expect((await f.health(override)).status).toBe(403);
  expect((await f.health(second)).status).toBe(200);
  expect((await f.health(consoleOrigin)).status).toBe(403);
  expect((await f.signup(override)).status).toBe(403);
  (await f.auth.$context).skipOriginCheck = false;
  const sdkSignup = (origin: string) =>
    f.auth.handler(
      new Request(override + '/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: '' },
        body: JSON.stringify(person()),
      })
    );
  expect((await sdkSignup(second)).status).toBe(403);
  const refused = await sdkSignup(override);
  expect(refused.status).toBe(400);
  expect((await refused.json()).code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
});

it('retains sign-in counters and selects only the newly trusted rightmost proxy suffix', async () => {
  const f = await fixture();
  const source = '192.0.2.125';
  const repeated = person();
  const signIn = (peer: string, chain: string, account = person()) =>
    f.send(
      new Request(first + '/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': chain },
        body: JSON.stringify({ email: account.email, password: account.password }),
      }),
      peer
    );
  for (let n = 0; n < 50; n++) {
    expect((await signIn(source, '192.0.2.' + (n + 1), n < 10 ? repeated : person())).status).toBe(
      401
    );
  }
  expect((await signIn(source, '192.0.2.80')).status).toBe(429);
  await f.publish(changed);
  const other = '198.51.100.8';
  expect((await signIn(other, '192.0.2.80, ' + source + ', 10.0.0.1')).status).toBe(429);
  expect((await signIn(source, other + ', invalid')).status).toBe(429);
  expect((await signIn(source, source + ', ' + other + ', 10.0.0.1')).status).toBe(401);
  expect((await signIn(other, '', repeated)).status).toBe(429);
});

it('checks signup on direct SDK calls even when the caller retained the original API', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'signup-policy-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  let enabled = true;
  const current = () => ({ auth: { signup: { enabled } } });
  const auth = createBetterAuth(coreDb, {
    env: {},
    openKitConfig: current(),
    currentOpenKitConfig: current,
  });
  const api = auth.api;
  enabled = false;
  const outcome = await api.signUpEmail({ body: person() }).then(
    () => 'created',
    (error) => error.body?.code
  );
  expect(outcome).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
  enabled = true;
  expect(Boolean((await api.signUpEmail({ body: person() })).user)).toBe(true);
});

it('keeps the exact SDK origin list with a pending request when only the console origin changes', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'sdk-origin-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  let allowed = consoleOrigin;
  const current = () => ({ server: { publicBaseUrl: first, cors: { origins: [allowed] } } });
  const auth = createBetterAuth(coreDb, {
    env: {},
    openKitConfig: current(),
    currentOpenKitConfig: current,
  });
  // Better Auth disables browser checks in its test environment. Exercise its normal browser boundary.
  (await auth.$context).skipOriginCheck = false;
  const signOut = (origin: string) => {
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: '', origin },
      body: '{}',
    };
    return auth.handler(new Request(first + '/api/auth/sign-out', init));
  };
  const { reading, release, request } = heldRequest('/api/auth/sign-out', {});
  const pending = auth.handler(request);
  try {
    expect(
      await Promise.race([reading.promise.then(() => 'reading'), pending.then((r) => r.status)])
    ).toBe('reading');
    allowed = second;
    expect((await signOut(consoleOrigin)).status).toBe(403);
    expect((await signOut(second)).status).toBe(200);
  } finally {
    release.resolve();
    await pending;
  }
  expect((await pending).status).toBe(200);
});

it('admits the public App and SDK origins independently under a deployment authentication URL override', async () => {
  const override = 'https://auth.example.test';
  const f = await fixture(override);
  (await f.auth.$context).skipOriginCheck = false;
  const sdk = (origin: string) =>
    f.auth.handler(
      new Request(override + '/api/auth/sign-out', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: '' },
        body: '{}',
      })
    );
  expect((await f.health(first)).status).toBe(200);
  expect((await f.health(override)).status).toBe(403);
  expect((await sdk(override)).status).toBe(200);
  expect((await sdk(first)).status).toBe(403);
  expect((await f.health(consoleOrigin)).status).toBe(200);
  expect((await sdk(consoleOrigin)).status).toBe(200);
});

it('keeps signup and origins on strict rejection and applies them independently of a held bind in safe mode', async () => {
  const f = await fixture();
  const mixed = {
    ...changed,
    server: { ...changed.server, bind: { host: '127.0.0.1', port: 3125 } },
  };
  expect((await f.save(mixed, await f.revision())).status).toBe(200);
  const rejected = await f.reload('strict');
  expect(rejected.status).toBe('rejected');
  expect((await f.signup(first)).status).toBe(200);
  expect((await f.health(second)).status).toBe(403);
  const applied = await f.reload('safe');
  expect(applied.plan.requiresRestart).toEqual([expect.objectContaining({ path: 'server.bind' })]);
  expect((await f.health(first)).status).toBe(403);
  expect((await f.signup(second)).status).toBe(400);
});

it('closes open registration for both App and SDK when the opt-in is removed', async () => {
  const f = await fixture();
  const retained = f.auth.api;
  expect((await f.signup(first)).status).toBe(200);
  await f.publish({ schemaVersion: 1, server: initial.server });
  const response = await f.signup(first);
  expect(response.status).toBe(400);
  expect((await response.json()).code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');
  await expect(retained.signUpEmail({ body: person() })).rejects.toMatchObject({
    body: { code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' },
  });
});
