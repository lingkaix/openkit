// openkit-test-platform: posix
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

/** The owner makes a link. Its code is what the holder of the link sends. */
async function inviteByLink(): Promise<string> {
  const { workspaceId, owner } = team;
  const { inviteLink } = ok(
    await core.call('workspace.invitation-create', { workspaceId, delivery: 'link' }, owner.session)
  );
  return new URL(inviteLink, WEB_ORIGIN).searchParams.get('code') ?? '';
}

const preview = (code: string, person: Person) =>
  core.call('workspace.invitation-preview', { code }, person.session);

it('shows the offer to a person with the link, who joins one time', async () => {
  // A-IDN-20
  const { workspaceId, member, outsider } = team;
  const code = await inviteByLink();
  const members = () => core.call('workspace.member-list', { workspaceId }, outsider.session);

  expect(ok(await preview(code, outsider))).toMatchObject({
    ...{ workspaceName: expect.any(String), inviterName: expect.any(String) },
    membershipStatus: null,
  });
  expect(ok(await preview(code, member))).toMatchObject({ membershipStatus: 'active' });
  expect((await members()).status).toBe(403);

  ok(await core.call('workspace.invitation-redeem', { code }, outsider.session));
  expect(ok(await members()).items).toContainEqual(
    expect.objectContaining({ userId: outsider.userId, status: 'active' })
  );
  expect((await preview(code, member)).status).toBe(403);
});

it('ends with the right of the person who made the link', async () => {
  // A-IDN-20, A-POL-26
  const { administrator, owner, outsider } = team;
  const code = await inviteByLink();
  ok(await core.call('user.disable', { targetUserId: owner.userId }, administrator.session));
  expect((await preview(code, outsider)).status).toBe(403);
  const redeem = await core.call('workspace.invitation-redeem', { code }, outsider.session);
  expect(redeem.status).toBe(403);
});
