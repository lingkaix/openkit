// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
  stopCores,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

/*
 * One person asks for the use of a secret, and another one decides. The decision counts the rights of
 * the person who decides, and the person who asked must still have theirs. The rules are in the
 * archived 20260703-vault_secret_injection.md, from "Vault grant requests", and in A-VLT-8 and A-POL-118.
 */

const ISSUE = 'vault.grant-issue';

let team: Awaited<ReturnType<typeof seedTeam>>;
let referenceId: string;
let core: Core;

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  const { workspaceId, administrator, dataRoot } = team;
  const before = await startCore({ dataRoot, mode: 'server', identified: true });
  const secret = {
    workspaceId,
    secretKind: 'git-login',
    material: `fixture-secret-${randomUUID()}`,
  };
  ({ referenceId } = ok(await before.call('vault.secret-create', secret, administrator.session)));
  await before.stop();
});

beforeEach(async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  core = await startCore({ dataRoot, mode: 'server', identified: true });
});

afterEach(stopCores);
afterAll(disposeCores);

/** The owner of the Workspace asks for a grant, and gets what somebody can decide about. */
async function ask() {
  const { workspaceId, owner } = team;
  const thread = { workspaceId, name: 'Asks for a grant', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  const requestId = randomUUID();
  const terms = {
    ...{ referenceId, ownerScope: 'workspace', lifetime: 'workspace' },
    injectionPath: 'runtime-token',
  };
  const { approvalRequestId, raisingTurnId: turnId } = ok(
    await core.call(
      'vault.grant-request',
      { workspaceId, threadId, requestId, terms },
      owner.session,
      requestId
    )
  );
  return { workspaceId, threadId, turnId, approvalRequestId };
}
type Asked = Awaited<ReturnType<typeof ask>>;

const approve = (asked: Asked, { session }: Person, requestId: string = randomUUID()) =>
  core.call('approval.respond', { ...asked, requestId, decision: 'granted' }, session, requestId);
const issue = ({ turnId: _turnId, ...asked }: Asked, { session }: Person) =>
  core.call(ISSUE, asked, session);
const grants = async () => {
  const { workspaceId, administrator } = team;
  return ok(await core.call('vault.grant-list', { workspaceId }, administrator.session)).items;
};

it('gives one grant when another person approves it, and the Audit names both', async () => {
  const { workspaceId, administrator, owner } = team;
  const asked = await ask();
  const requestId = randomUUID();
  const first = ok(await approve(asked, administrator, requestId));
  expect(first).toMatchObject({ status: 'granted' });
  expect(ok(await approve(asked, administrator, requestId))).toEqual(first);
  const issued = ok(await issue(asked, administrator));
  const { grantId } = issued;
  // A repeat gets the first answer. It makes no second grant and no second Audit event.
  expect(ok(await issue(asked, administrator))).toEqual(issued);
  expect(await grants()).toMatchObject([
    {
      ...{ grantId, vaultReferenceId: referenceId, approvalId: asked.approvalRequestId },
      allowedInjectionPaths: ['runtime-token'],
    },
  ]);
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 100 }, administrator.session)
  );
  const about = auditEvents.filter(({ action }: { action: string }) => action === ISSUE);
  expect(about).toMatchObject([
    {
      actor: { kind: 'user', id: administrator.userId },
      summary: expect.stringMatching(
        new RegExp(`${owner.userId} asked for it and ${administrator.userId} approved it`)
      ),
    },
  ]);
});

it('refuses a repeat with another input, and keeps the first one', async () => {
  const { workspaceId, administrator, owner } = team;
  const asked = await ask();
  const requestId = randomUUID();
  ok(await approve(asked, administrator, requestId));
  const other = { ...asked, requestId, decision: 'denied' };
  const reply = await core.call('approval.respond', other, administrator.session, requestId);
  expect(reply.status).toBe(409);
  ok(await issue(asked, administrator));
  // The approval is the identity of the issue, and it belongs to one Thread.
  const thread = { workspaceId, name: 'Another one', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  expect((await issue({ ...asked, threadId }, administrator)).status).toBe(404);
  expect(await grants()).toHaveLength(1);
});

it('refuses a person who may not approve, also the one who asked', async () => {
  const { administrator, member, owner } = team;
  const asked = await ask();
  for (const person of [member, owner])
    expect(await approve(asked, person)).toMatchObject({
      status: 403,
      body: { code: expect.stringMatching(/denied|required/) },
    });
  ok(await approve(asked, administrator));
  // The member does not see the request of another person; the owner sees it, and may not issue it.
  expect((await issue(asked, member)).status).toBe(404);
  expect((await issue(asked, owner)).status).toBe(403);
  expect(await grants()).toEqual([]);
});

it('gives no grant when the person who asked signed out before the approval', async () => {
  const { administrator, owner } = team;
  const asked = await ask();
  const headers = { 'content-type': 'application/json', origin: WEB_ORIGIN };
  const signOut = { method: 'POST', headers, body: '{}' };
  expect((await core.request('/api/auth/sign-out', signOut, owner.session)).status).toBe(200);
  expect((await approve(asked, administrator)).status).toBe(403);
  expect(await grants()).toEqual([]);
});
