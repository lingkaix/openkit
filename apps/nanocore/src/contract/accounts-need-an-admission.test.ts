// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { betterAuth } from 'better-auth';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  openSession,
  PASSWORD,
  type Person,
  type Reply,
  setUpAdministrator,
  startCore,
  startEmptyDeployment,
  WEB_ORIGIN,
} from '../test-support/core-process.js';

const execFileAsync = promisify(execFile);
const OPERATOR_ENTRY = fileURLToPath(new URL('../../dist/openkit-operator.js', import.meta.url));

let core: Core;
let setupToken: string;

beforeEach(async () => {
  const initial = await startEmptyDeployment(false);
  setupToken = initial.setupToken;
  const { dataRoot } = initial.core;
  await initial.core.stop();
  await execFileAsync(
    process.execPath,
    [
      OPERATOR_ENTRY,
      'bootstrap',
      'set-browser-origin',
      '--data-root',
      dataRoot,
      '--origin',
      WEB_ORIGIN,
      '--request-id',
      randomUUID(),
    ],
    {
      env: { ...process.env, OPENKIT_CORE_MODE: 'server' },
      timeout: 30_000,
    }
  );
  core = await startCore({ dataRoot, mode: 'server', movableClock: true });
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** The names in this list under which the administrator finds an account. */
async function known(administrator: Person, names: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const name of names) {
    const selector = { email: `${name}@example.invalid` };
    const reply = await core.call('user.lookup', { selector }, administrator.session);
    if (reply.status !== 404) {
      ok(reply);
      found.push(name);
    }
  }
  return found;
}

async function invite(administrator: Person, name: string, lifetime = 3_600_000): Promise<string> {
  return ok(
    await core.call(
      'user.registration-invite',
      {
        email: `${name}@example.invalid`,
        expiresAt: new Date(Date.now() + lifetime).toISOString(),
      },
      administrator.session
    )
  ).code;
}

/** Registers one account with an invitation code, as the public registration page does. */
async function register(code: string, name: string): Promise<number> {
  const { status } = await core.request('/api/auth/registration/complete', {
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify({ code, name, password: PASSWORD }),
  });
  return status;
}

describe('the setup Token of a new deployment', () => {
  it('creates one administrator once, also when it is used twice at the same time', async () => {
    // A-IDN-1, A-FLT-60
    const wrong = await setUpAdministrator(core, `${setupToken.slice(0, -4)}AAAA`, 'intruder');
    expect(wrong.status, wrong.raw).toBeGreaterThanOrEqual(400);

    const names = ['first', 'second'];
    const replies = await Promise.all(
      names.map((name) => setUpAdministrator(core, setupToken, name))
    );
    expect(replies.filter(({ status }) => status < 300)).toHaveLength(1);
    const winner = replies[0]!.status < 300 ? 'first' : 'second';
    const administrator = await openSession(core, winner);
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      const late = await setUpAdministrator(core, setupToken, 'late');
      expect(late.status, late.raw).toBeGreaterThanOrEqual(400);
      expect(await known(administrator, [...names, 'late', 'intruder'])).toEqual([winner]);
    }
  });
});

describe('a new account', () => {
  it('is refused without an invitation, while open registration is off', async () => {
    // A-IDN-1
    ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    await expect(openSession(core, 'stranger', 'sign-up')).rejects.toThrow('sign-up');
    expect(await register('A'.repeat(43), 'stranger')).toBeGreaterThanOrEqual(400);
    expect(await known(administrator, ['stranger'])).toEqual([]);
  });

  it('is created once by a current invitation, and gives no access to a Workspace', async () => {
    // A-IDN-1, A-IDN-2, A-IDN-3
    ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    const { id: workspaceId } = ok(
      await core.call('workspace.create', { name: 'Existing' }, administrator.session)
    );
    const code = await invite(administrator, 'guest');
    expect(await known(administrator, ['guest'])).toEqual([]);
    expect(await register(code, 'guest')).toBe(200);
    expect(await register(code, 'again')).toBeGreaterThanOrEqual(400);
    expect(await known(administrator, ['guest'])).toEqual(['guest']);

    const guest = await openSession(core, 'guest');
    const listed = await core.call('workspace.list', {}, guest.session);
    expect(ok(listed).items).toHaveLength(1);
    expect(listed.raw).not.toContain(workspaceId);
    const read = await core.call('workspace.read', { workspaceId }, guest.session);
    expect(read.status).toBe(403);
    const invitation = {
      email: 'other@example.invalid',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const refused = await core.call('user.registration-invite', invitation, guest.session);
    expect(refused.status, refused.raw).toBe(403);
  });

  it('reads an invitation without using it, then shows a renamed display name to someone else', async () => {
    const beforeSetup = await core.request('/api/auth/registration/lookup', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ code: 'A'.repeat(43) }),
    });
    expect(beforeSetup.status).toBe(400);
    expect(beforeSetup.body).toMatchObject({
      message: 'Registration invitation is invalid or expired.',
      code: 'REGISTRATION_INVALID',
    });
    const closed = await core.request('/api/auth/registration/open', {
      method: 'GET',
      headers: { origin: WEB_ORIGIN },
    });
    expect(closed.status).toBe(200);
    expect(closed.body).toEqual({ open: false });

    ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    const first = await invite(administrator, 'guest');
    const replacement = await invite(administrator, 'guest');
    const replaced = await core.request('/api/auth/registration/lookup', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ code: first }),
    });
    expect(replaced.status).toBe(400);
    expect(replaced.body.message).toBe('Registration invitation is invalid or expired.');
    const lookedUp = await core.request('/api/auth/registration/lookup', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ code: replacement }),
    });
    expect(lookedUp.status).toBe(200);
    expect(lookedUp.body.email).toBe('guest@example.invalid');
    expect(Number.isFinite(Date.parse(lookedUp.body.expiresAt))).toBe(true);
    expect(Object.keys(lookedUp.body).sort()).toEqual(['email', 'expiresAt']);
    expect(await known(administrator, ['guest'])).toEqual([]);
    const again = await core.request('/api/auth/registration/lookup', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ code: replacement }),
    });
    expect(again.body).toEqual(lookedUp.body);
    expect(await register(replacement, 'guest')).toBe(200);
    const used = await core.request('/api/auth/registration/lookup', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ code: replacement }),
    });
    expect(used.status).toBe(400);
    expect(used.body.message).toBe(replaced.body.message);

    const guest = await openSession(core, 'guest');
    const renamed = await core.request(
      '/api/auth/update-user',
      {
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({ name: 'River Guest' }),
      },
      guest.session
    );
    expect(renamed.status).toBe(200);
    const seen = ok(
      await core.call(
        'user.lookup',
        { selector: { email: 'guest@example.invalid' } },
        administrator.session
      )
    );
    expect(seen.displayName).toBe('River Guest');
    const withEmail = await core.request(
      '/api/auth/update-user',
      {
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify({ name: 'Other', email: 'other@example.invalid' }),
      },
      guest.session
    );
    expect(withEmail.status).toBeGreaterThanOrEqual(400);
    const unchanged = ok(
      await core.call(
        'user.lookup',
        { selector: { email: 'guest@example.invalid' } },
        administrator.session
      )
    );
    expect(unchanged.displayName).toBe('River Guest');
    expect(unchanged.userId).toBe(seen.userId);
  });

  it('has one personal Workspace that this person owns, also when its first requests arrive together', async () => {
    // A-IDN-22, A-STO-57
    ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    expect(await register(await invite(administrator, 'guest'), 'guest')).toBe(200);
    const { userId, session } = await openSession(core, 'guest');
    const first = await Promise.all(
      Array.from({ length: 4 }, () => core.call('workspace.list', {}, session))
    );
    const own = (reply: (typeof first)[number]): string[] =>
      ok(reply).items.map((item: { workspace: { id: string } }) => item.workspace.id);
    const [workspaceId] = own(first[0]!) as [string];
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      for (const reply of [...first, await core.call('workspace.list', {}, session)])
        expect(own(reply)).toEqual([workspaceId]);
      const { items } = ok(await core.call('workspace.member-list', { workspaceId }, session));
      expect(items).toMatchObject([{ userId, isOwner: true, status: 'active' }]);
      ok(await core.call('thread.create', { workspaceId, name: 'Mine' }, session));
    }
  });

  it('is refused after its invitation expires', async () => {
    // A-IDN-1
    ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    const code = await invite(administrator, 'slow', 60_000);
    await core.passTime(60_001);
    expect(await register(code, 'slow')).toBeGreaterThanOrEqual(400);
    expect(await known(administrator, ['slow'])).toEqual([]);
  });
});

describe('an account whose person cannot sign in', () => {
  const email = (name: string) => `${name}@example.invalid`;

  /** One sign-in attempt, as the public sign-in page sends it. */
  async function attempt(name: string, password: string): Promise<Reply> {
    return core.request('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: email(name), password }),
    });
  }

  it('tells an administrator why sign-in is refused, and tells the person nothing new', async () => {
    const { token } = ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    expect(await register(await invite(administrator, 'guest'), 'guest')).toBe(200);
    const guest = await openSession(core, 'guest');
    const read = async (name: string, caller: Caller = administrator.session) =>
      ok(await core.call('user.sign-in-read', { selector: { email: email(name) } }, caller));
    const account = { userId: guest.userId, displayName: 'guest', status: 'active' };
    const quiet = { invitation: null, waitSeconds: null, lastRefusal: null };

    expect(await read('guest')).toEqual({ account, hasPassword: true, ...quiet });
    expect(await read('nobody')).toEqual({ account: null, hasPassword: false, ...quiet });
    await invite(administrator, 'invited');
    const invited = await read('invited');
    expect(invited).toMatchObject({ account: null, hasPassword: false });
    expect(Date.parse(invited.invitation.expiresAt)).toBeGreaterThan(Date.now());

    const wrong = await attempt('guest', 'not-the-password');
    const unknown = await attempt('nobody', 'not-the-password');
    expect(wrong.status).toBe(401);
    expect({ status: unknown.status, body: unknown.body }).toEqual({
      status: wrong.status,
      body: wrong.body,
    });
    const refused = await read('guest', { authorization: `Bearer ${token}` });
    expect(refused).toMatchObject({ waitSeconds: null, lastRefusal: { reason: 'credentials' } });
    expect(Math.abs(Date.now() - Date.parse(refused.lastRefusal.at))).toBeLessThan(60_000);
    expect(JSON.stringify(refused)).not.toContain(email('guest'));

    for (const caller of [guest.session, {}]) {
      const reply = await core.call(
        'user.sign-in-read',
        { selector: { targetUserId: administrator.userId } },
        caller
      );
      expect(reply.status, reply.raw).toBeGreaterThanOrEqual(401);
      expect(reply.raw).not.toContain('lastRefusal');
    }

    const incomplete = await core.request('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: email('guest') }),
    });
    expect(incomplete.status, incomplete.raw).toBe(400);
    expect((await read('guest')).lastRefusal.reason).toBe('other');

    ok(await core.call('user.disable', { targetUserId: guest.userId }, administrator.session));
    expect((await attempt('guest', PASSWORD)).status).toBe(403);
    expect(await read('guest')).toMatchObject({
      account: { ...account, status: 'disabled' },
      lastRefusal: { reason: 'disabled' },
    });
  });

  it('shows how long the person has to wait after too many tries, until the server starts again', async () => {
    ok(await setUpAdministrator(core, setupToken));
    const administrator = await openSession(core, 'administrator');
    expect(await register(await invite(administrator, 'guest'), 'guest')).toBe(200);
    const read = async () =>
      ok(
        await core.call(
          'user.sign-in-read',
          { selector: { email: email('guest') } },
          administrator.session
        )
      );
    for (let count = 0; count < 10; count += 1)
      expect((await attempt('guest', 'not-the-password')).status).toBe(401);
    expect((await attempt('guest', PASSWORD)).status).toBe(429);
    const waiting = await read();
    expect(waiting.lastRefusal.reason).toBe('too-many-tries');
    expect(waiting.waitSeconds).toBeGreaterThan(0);
    expect(waiting.waitSeconds).toBeLessThanOrEqual(900);

    await crash();
    expect(await read()).toMatchObject({ hasPassword: true, waitSeconds: null, lastRefusal: null });
    expect((await attempt('guest', PASSWORD)).status).toBe(200);
    expect(await read()).toMatchObject({ waitSeconds: null, lastRefusal: null });
  });

  it('has no way to ask for a new password without an administrator', async () => {
    ok(await setUpAdministrator(core, setupToken));
    for (const [path, body] of [
      ['/api/auth/request-password-reset', { email: email('administrator') }],
      ['/api/auth/reset-password', { newPassword: `${PASSWORD}-new`, token: 'A'.repeat(24) }],
    ] as const) {
      const reply = await core.request(path, {
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: JSON.stringify(body),
      });
      expect(reply.status, `${path} ${reply.raw}`).toBe(404);
    }
    expect((await attempt('administrator', PASSWORD)).status).toBe(200);
  });

  it('reaches the sign-in paths of the product, and every other path of the sign-in library answers as unknown', async () => {
    ok(await setUpAdministrator(core, setupToken));
    const { session } = await openSession(core, 'administrator');
    const send = (path: string, method: string) =>
      core.request(
        `/api/auth${path}`,
        {
          method,
          redirect: 'manual',
          headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
          ...(method === 'GET' ? {} : { body: '{}' }),
        },
        session
      );
    const offered = [
      '/sign-up/email',
      '/sign-in/email',
      '/get-session',
      '/change-password',
      '/update-user',
    ];
    // The library names its own paths, so a path that a later version adds is asked here too.
    const library = Object.values(
      betterAuth({ secret: randomUUID(), emailAndPassword: { enabled: true } }).api
    ).flatMap(({ path, options }: { path?: string; options: { method: string | string[] } }) =>
      path ? [options.method].flat().map((method) => ({ path, method })) : []
    );
    expect(library.map(({ path }) => path)).toEqual(
      expect.arrayContaining([...offered, '/sign-out', '/list-sessions'])
    );
    const spellings = [
      (path: string) => path,
      (path: string) => `${path}/`,
      (path: string) => `/${path}`,
      (path: string) => path.toUpperCase(),
      (path: string) => path.replace(/[a-z]/, (letter) => `%${letter.charCodeAt(0).toString(16)}`),
    ];
    const open: string[] = [];
    for (const { path, method } of library) {
      if (path === '/sign-out') continue;
      const asked = path.replaceAll(/:\w+/g, 'x');
      for (const spell of offered.includes(path) ? spellings.slice(0, 1) : spellings) {
        const reply = await send(spell(asked), method);
        const unknown = await send(spell('/no-such-path'), method);
        expect(unknown.status).toBe(404);
        if (reply.status !== 404 || reply.raw !== unknown.raw) open.push(spell(path));
      }
    }
    expect([...new Set(open)].sort()).toEqual([...offered].sort());
    expect((await send('/sign-out', 'POST')).status).toBe(200);
  });
});
