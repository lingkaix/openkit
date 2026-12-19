import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createCoreClient } from '@openkit/core-client';
import { expect, it, onTestFinished } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { createApp, createLoopbackAppFetch } from '../test-support/app.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { createOpenKitAccessTokenRecord } from './access-token-store.js';
import { createBetterAuth } from './better-auth.js';

// Identity / account creation. A registration invitation permits one self-setup without assigning membership.
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pending-registration-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const operator = await createTestOperationsAdministrator(coreDb);
  const baseUrl = 'http://127.0.0.1';
  const auth = createBetterAuth(coreDb, {
    mode: 'server',
    openKitConfig: { auth: { signup: { enabled: false } } },
    env: { BETTER_AUTH_SECRET: randomUUID(), BETTER_AUTH_URL: baseUrl },
  });
  const app = createApp({
    mode: 'server',
    coreDb,
    dataRoot,
    auth,
    store: createTestStore({ dataRoot }),
  });
  const transport = { baseUrl, fetch: createLoopbackAppFetch(app) };
  const client = (access: string) =>
    createCoreClient({ ...transport, headers: { authorization: 'Bearer ' + access } }).operations;
  const admin = client(operator.token.secret);
  const person = createCoreClient(transport).auth.email;
  const email = randomUUID() + '@example.test';
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const issue = () => admin['user.registration-invite']({ email, expiresAt });
  const lookup = () => admin['user.lookup']({ selector: { email } });
  return { person, admin, operator, client, issue, lookup, email, expiresAt, coreDb };
}
it('creates no User before setup, binds redemption to the invited address and accepts exactly one completion', async () => {
  const f = await fixture();
  const { code } = await f.issue();
  await expect(f.lookup()).rejects.toMatchObject({ status: 404 });
  const audit = listServerAuditEvents(f.coreDb);
  expect(
    audit.some(
      (event) =>
        event.action === 'user.registration-invite' &&
        event.actor?.kind === 'integration' &&
        event.actor.id === f.operator.token.tokenId &&
        event.outcome === 'succeeded'
    )
  ).toBe(true);
  expect(JSON.stringify(audit).includes(code)).toBe(false);
  expect(JSON.stringify(audit).includes(f.email)).toBe(false);
  const name = 'Invited account';
  const password = randomUUID();
  const complete = () => f.person.completeRegistration({ code, name, password });
  const results = await Promise.allSettled([complete(), complete()]);
  expect(results.filter((r) => r.status === 'fulfilled')).toEqual([
    { status: 'fulfilled', value: { success: true } },
  ]);
  expect(results.some((r) => r.status === 'rejected' && r.reason.status === 400)).toBe(true);
  await expect(complete()).rejects.toMatchObject({ status: 400 });
  const user = await f.lookup();
  expect(user.displayName).toBe(name);
  await expect(f.issue().then(() => true)).rejects.toMatchObject({ status: 409 });
  const signIn = await f.person.signIn({ email: f.email, password });
  expect(signIn.user.id).toBe(user.userId);
});
it('refuses a past expiry, an ungranted administrator bearer and a User client', async () => {
  const f = await fixture();
  await expect(
    f.admin['user.registration-invite']({
      email: f.email,
      expiresAt: new Date(0).toISOString(),
    }).then(() => true)
  ).rejects.toMatchObject({ status: 400 });
  const ungranted = createOpenKitAccessTokenRecord(f.coreDb, {
    scope: 'server-admin',
    ownerUserId: f.operator.actor.userId,
    expiresAt: f.expiresAt,
    workspaceIds: [],
  });
  await expect(
    f
      .client(ungranted.secret)
      ['user.registration-invite']({ email: f.email, expiresAt: f.expiresAt })
      .then(() => true)
  ).rejects.toMatchObject({ status: 403 });
  const member = await f.admin['token.create']({ scope: 'user', expiresAt: f.expiresAt });
  await expect(
    f
      .client(member.token)
      ['user.registration-invite']({ email: f.email, expiresAt: f.expiresAt })
      .then(() => true)
  ).rejects.toMatchObject({ status: 403 });
  await expect(f.lookup()).rejects.toMatchObject({ status: 404 });
});

it('replaces a pending invitation without changing an existing account or admitting an earlier code', async () => {
  const f = await fixture();
  const first = await f.issue();
  const second = await f.issue();
  const setup = { name: 'Recipient', password: randomUUID() };
  await expect(f.person.completeRegistration({ ...first, ...setup })).rejects.toMatchObject({
    status: 400,
  });
  await expect(f.lookup()).rejects.toMatchObject({ status: 404 });
  await expect(f.person.completeRegistration({ ...second, ...setup })).resolves.toEqual({
    success: true,
  });
  await expect(f.lookup()).resolves.toMatchObject({ displayName: setup.name, status: 'active' });
});

it('refuses an invitation that expires after issue and leaves the account absent', async () => {
  const f = await fixture();
  await expect(f.lookup()).rejects.toMatchObject({ status: 404 });
  // The native writer uses wall time in a different thread. Wait only until the issued expiry.
  const expiry = Date.now() + 3_000;
  const { code } = await f.admin['user.registration-invite']({
    email: f.email,
    expiresAt: new Date(expiry).toISOString(),
  });
  await wait(Math.max(0, expiry - Date.now()));
  await expect(
    f.person.completeRegistration({ code, name: 'Recipient', password: randomUUID() })
  ).rejects.toMatchObject({ status: 400 });
  await expect(f.lookup()).rejects.toMatchObject({ status: 404 });
});
