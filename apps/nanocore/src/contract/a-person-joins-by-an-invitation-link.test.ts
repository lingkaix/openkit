// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { WorkspaceSharingErrorSchema } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  runningCore,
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

beforeEach(async () => {
  core = await runningCore(core);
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

it('makes one link for a repeated request, and shows its code only the first time', async () => {
  // A-FLT-57, A-FLT-60, A-IDN-20
  const { workspaceId, owner, member } = team;
  const requestId = randomUUID();
  const input = { workspaceId, delivery: 'link' };
  const create = (body: Readonly<Record<string, unknown>>) =>
    core.call('workspace.invitation-create', body, owner.session, requestId);
  const made = async () =>
    ok(await core.call('workspace.invitation-list', { workspaceId }, owner.session)).items.map(
      ({ invitationId }: { invitationId: string }) => invitationId
    );
  const before = await made();
  const { invitation, inviteLink } = ok(await create(input));
  const code = new URL(inviteLink, WEB_ORIGIN).searchParams.get('code')!;
  expect(await made()).toHaveLength(before.length + 1);

  expect(ok(await create(input))).toEqual({ invitation });
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  expect(ok(await create(input))).toEqual({ invitation });
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const other = await create({ ...input, expiresAt });
  expect(other.status, other.raw).toBe(409);
  expect(other.body.code).toBe('idempotency_key_conflict');
  // Nothing else was made, and the code that was shown still opens this invitation.
  expect(await made()).toHaveLength(before.length + 1);
  expect(ok(await preview(code, member))).toMatchObject({ workspaceName: expect.any(String) });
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

/** Signs up one fresh human account with an explicit display name through the public auth route. */
async function signUpPerson(localPart: string, name: string): Promise<Person> {
  const email = `${localPart}@example.invalid`;
  const response = await core.send('/api/auth/sign-up/email', {
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify({ email, password: 'test-password-1234', name }),
  });
  if (!response.ok) throw new Error(`sign-up ${response.status}: ${await response.text()}`);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const { user } = (await response.json()) as { user: { id: string } };
  return { userId: user.id, email, session: { cookie } };
}

it('shows authorized Workspace and member names on invitations and member lists without disclosing withdrawn, expired, or removed records', async () => {
  const samira = await signUpPerson('samira-names', 'Samira');
  const alexOne = await signUpPerson('alex-one-names', 'Alex');
  const alexTwo = await signUpPerson('alex-two-names', 'Alex');
  const emailNamed = await signUpPerson('alias-names', 'alias@example.invalid');
  const unaccepted = await signUpPerson('nadia-names', 'Nadia');
  const decliner = await signUpPerson('tariq-names', 'Tariq');
  const revokee = await signUpPerson('lina-names', 'Lina');
  const expirer = await signUpPerson('omar-names', 'Omar');
  const departed = await signUpPerson('hana-names', 'Hana');
  const disabledMember = await signUpPerson('kieran-names', 'Kieran');
  const staleInviter = await signUpPerson('farid-names', 'Farid');

  const cedarId = ok(await core.call('workspace.create', { name: 'Cedar' }, samira.session))
    .id as string;
  const birchId = ok(await core.call('workspace.create', { name: 'Birch' }, staleInviter.session))
    .id as string;

  const invite = async (
    workspaceId: string,
    inviter: Person,
    invitee: Person,
    expiresAt?: string
  ) =>
    ok(
      await core.call(
        'workspace.invitation-create',
        { workspaceId, inviteeEmail: invitee.email, ...(expiresAt ? { expiresAt } : {}) },
        inviter.session
      )
    ).invitation as { invitationId: string; revision: number };

  const accept = async (invitee: Person, invitationId: string, expectedRevision: number) =>
    ok(
      await core.call(
        'workspace.my-invitation-accept',
        { invitationId, expectedRevision },
        invitee.session
      )
    );

  const alexOneInv = await invite(cedarId, samira, alexOne);
  const alexTwoInv = await invite(cedarId, samira, alexTwo);
  const emailNamedInv = await invite(cedarId, samira, emailNamed);
  const departedInv = await invite(cedarId, samira, departed);
  const disabledInv = await invite(cedarId, samira, disabledMember);
  const unacceptedInv = await invite(cedarId, samira, unaccepted);
  const declinerInv = await invite(cedarId, samira, decliner);
  const revokeeInv = await invite(cedarId, samira, revokee);
  const expirerInv = await invite(
    cedarId,
    samira,
    expirer,
    new Date(Date.now() + 1_200).toISOString()
  );
  const birchInv = await invite(birchId, staleInviter, alexOne);

  // Pending invitations disclose the Workspace name and inviter name before the invitee decides.
  const alexPending = ok(
    await core.call('workspace.my-invitation-list', {}, alexOne.session)
  ).items;
  expect(alexPending).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        invitationId: alexOneInv.invitationId,
        effectiveStatus: 'pending',
        workspaceName: 'Cedar',
        inviterName: 'Samira',
      }),
      expect.objectContaining({
        invitationId: birchInv.invitationId,
        effectiveStatus: 'pending',
        workspaceName: 'Birch',
        inviterName: 'Farid',
      }),
    ])
  );

  await accept(alexOne, alexOneInv.invitationId, alexOneInv.revision);
  await accept(alexTwo, alexTwoInv.invitationId, alexTwoInv.revision);
  await accept(emailNamed, emailNamedInv.invitationId, emailNamedInv.revision);
  await accept(departed, departedInv.invitationId, departedInv.revision);
  await accept(disabledMember, disabledInv.invitationId, disabledInv.revision);

  ok(
    await core.call(
      'workspace.my-invitation-decline',
      { invitationId: declinerInv.invitationId, expectedRevision: declinerInv.revision },
      decliner.session
    )
  );
  ok(
    await core.call(
      'workspace.invitation-revoke',
      {
        workspaceId: cedarId,
        invitationId: revokeeInv.invitationId,
        expectedRevision: revokeeInv.revision,
      },
      samira.session
    )
  );

  const departedRow = (
    ok(await core.call('workspace.member-list', { workspaceId: cedarId }, samira.session))
      .items as {
      userId: string;
      revision: number;
    }[]
  ).find((entry) => entry.userId === departed.userId)!;
  ok(
    await core.call(
      'workspace.member-remove',
      {
        workspaceId: cedarId,
        targetUserId: departed.userId,
        expectedRevision: departedRow.revision,
      },
      samira.session
    )
  );

  ok(
    await core.call(
      'user.disable',
      { targetUserId: disabledMember.userId },
      team.administrator.session
    )
  );
  ok(
    await core.call(
      'user.disable',
      { targetUserId: staleInviter.userId },
      team.administrator.session
    )
  );

  ok(
    await core.call(
      'workspace.update',
      { workspaceId: cedarId, name: 'Cedar Studio' },
      samira.session
    )
  );

  await expect
    .poll(
      async () =>
        (
          ok(await core.call('workspace.my-invitation-list', {}, expirer.session)).items as {
            invitationId: string;
            effectiveStatus: string;
          }[]
        ).find((entry) => entry.invitationId === expirerInv.invitationId)?.effectiveStatus,
      { timeout: 10_000, interval: 100 }
    )
    .toBe('expired');

  // Accepted active member sees current Workspace and active inviter; disabled inviter's pending offer drops both labels.
  const alexAfter = ok(await core.call('workspace.my-invitation-list', {}, alexOne.session)).items;
  expect(alexAfter).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        invitationId: alexOneInv.invitationId,
        effectiveStatus: 'accepted',
        workspaceName: 'Cedar Studio',
        inviterName: 'Samira',
      }),
      expect.objectContaining({
        invitationId: birchInv.invitationId,
        effectiveStatus: 'pending',
        workspaceName: null,
        inviterName: null,
      }),
    ])
  );

  // Declined, revoked, expired, and removed-member invitations disclose no Workspace or inviter name.
  for (const [person, invitationId, status] of [
    [decliner, declinerInv.invitationId, 'declined'],
    [revokee, revokeeInv.invitationId, 'revoked'],
    [expirer, expirerInv.invitationId, 'expired'],
    [departed, departedInv.invitationId, 'accepted'],
  ] as const) {
    const mine = ok(await core.call('workspace.my-invitation-list', {}, person.session)).items;
    expect(mine).toContainEqual(
      expect.objectContaining({
        invitationId,
        effectiveStatus: status,
        workspaceName: null,
        inviterName: null,
      })
    );
  }

  // Ordinary active member sees active member names, distinguishes duplicate names by userId, and never sees removed, disabled, or email-like names.
  const visibleMembers = ok(
    await core.call('workspace.member-list', { workspaceId: cedarId }, alexOne.session)
  ).items as { userId: string; status: string; displayName?: string | null }[];
  expect(visibleMembers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ userId: samira.userId, status: 'active', displayName: 'Samira' }),
      expect.objectContaining({ userId: alexOne.userId, status: 'active', displayName: 'Alex' }),
      expect.objectContaining({ userId: alexTwo.userId, status: 'active', displayName: 'Alex' }),
      expect.objectContaining({ userId: emailNamed.userId, status: 'active', displayName: null }),
      expect.objectContaining({ userId: departed.userId, status: 'removed', displayName: null }),
      expect.objectContaining({
        userId: disabledMember.userId,
        status: 'active',
        displayName: null,
      }),
    ])
  );
  const alexMatches = visibleMembers.filter((entry) => entry.displayName === 'Alex');
  expect(alexMatches.map((entry) => entry.userId).sort()).toEqual(
    [alexOne.userId, alexTwo.userId].sort()
  );

  // Manager invitation list never acts as an unaccepted-invitee lookup oracle and hides withdrawn, declined, expired, and removed-member labels.
  const cedarInvitations = ok(
    await core.call('workspace.invitation-list', { workspaceId: cedarId }, samira.session)
  ).items;
  expect(cedarInvitations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        invitationId: unacceptedInv.invitationId,
        effectiveStatus: 'pending',
        workspaceName: 'Cedar Studio',
        inviterName: 'Samira',
        inviteeName: null,
      }),
      expect.objectContaining({
        invitationId: alexOneInv.invitationId,
        effectiveStatus: 'accepted',
        workspaceName: 'Cedar Studio',
        inviterName: 'Samira',
        inviteeName: 'Alex',
      }),
      expect.objectContaining({
        invitationId: departedInv.invitationId,
        effectiveStatus: 'accepted',
        workspaceName: 'Cedar Studio',
        inviterName: 'Samira',
        inviteeName: null,
      }),
      expect.objectContaining({
        invitationId: revokeeInv.invitationId,
        effectiveStatus: 'revoked',
        workspaceName: null,
        inviterName: null,
        inviteeName: null,
      }),
      expect.objectContaining({
        invitationId: declinerInv.invitationId,
        effectiveStatus: 'declined',
        workspaceName: null,
        inviterName: null,
        inviteeName: null,
      }),
      expect.objectContaining({
        invitationId: expirerInv.invitationId,
        effectiveStatus: 'expired',
        workspaceName: null,
        inviterName: null,
        inviteeName: null,
      }),
    ])
  );
});

it('gives one identical unavailable answer for every address that cannot be invited', async () => {
  const host = await signUpPerson('invite-refusal-host', 'Host');
  const existingMember = await signUpPerson('invite-refusal-member', 'Existing Member');
  const alreadyInvited = await signUpPerson('invite-refusal-pending', 'Already Invited');
  const disabledPerson = await signUpPerson('invite-refusal-disabled', 'Disabled Person');

  const workspaceId = ok(await core.call('workspace.create', { name: 'Row Two' }, host.session))
    .id as string;

  const memberInv = ok(
    await core.call(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail: existingMember.email },
      host.session
    )
  ).invitation as { invitationId: string; revision: number };
  ok(
    await core.call(
      'workspace.my-invitation-accept',
      { invitationId: memberInv.invitationId, expectedRevision: memberInv.revision },
      existingMember.session
    )
  );
  ok(
    await core.call(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail: alreadyInvited.email },
      host.session
    )
  );
  ok(
    await core.call(
      'user.disable',
      { targetUserId: disabledPerson.userId },
      team.administrator.session
    )
  );

  const expectedMessage =
    'This person cannot be invited now. Look at the members and the open invitations. If they are in neither, ask the administrator.';
  const states = [
    existingMember.email,
    alreadyInvited.email,
    disabledPerson.email,
    'never-registered-invitee@example.invalid',
  ];
  const answers = [];
  for (const inviteeEmail of states) {
    const response = await core.call(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail },
      host.session
    );
    expect(response.status, response.raw).toBe(409);
    expect(response.body.code).toBe('invitee_unavailable');
    expect(response.body.message).toBe(expectedMessage);
    expect(response.body.details).toBeUndefined();
    expect(WorkspaceSharingErrorSchema.safeParse(response.body).success).toBe(true);
    answers.push(
      JSON.stringify({
        status: response.status,
        code: response.body.code,
        message: response.body.message,
        details: response.body.details,
      })
    );
  }
  expect(new Set(answers).size).toBe(1);
});

it('tells the caller to reload on revision conflict and ask for a new invitation when ended, without details', async () => {
  const host = await signUpPerson('invite-answer-host', 'Answer Host');
  const invitee = await signUpPerson('invite-answer-guest', 'Answer Guest');
  const workspaceId = ok(await core.call('workspace.create', { name: 'Row Three' }, host.session))
    .id as string;

  const created = ok(
    await core.call(
      'workspace.invitation-create',
      { workspaceId, inviteeEmail: invitee.email },
      host.session
    )
  ).invitation as { invitationId: string; revision: number };

  const stale = await core.call(
    'workspace.my-invitation-accept',
    { invitationId: created.invitationId, expectedRevision: created.revision + 5 },
    invitee.session
  );
  expect(stale.status, stale.raw).toBe(409);
  expect(stale.body.code).toBe('revision_conflict');
  expect(stale.body.message).toBe('This record changed. Reload it and try again.');
  expect(stale.body.details).toBeUndefined();
  expect(WorkspaceSharingErrorSchema.safeParse(stale.body).success).toBe(true);

  const revoked = ok(
    await core.call(
      'workspace.invitation-revoke',
      {
        workspaceId,
        invitationId: created.invitationId,
        expectedRevision: created.revision,
      },
      host.session
    )
  ).invitation as { invitationId: string; revision: number };

  const ended = await core.call(
    'workspace.my-invitation-accept',
    { invitationId: created.invitationId, expectedRevision: revoked.revision },
    invitee.session
  );
  expect(ended.status, ended.raw).toBe(409);
  expect(ended.body.code).toBe('invitation_not_pending');
  expect(ended.body.message).toBe('This invitation ended. Ask for a new one.');
  expect(ended.body.details).toBeUndefined();
  expect(WorkspaceSharingErrorSchema.safeParse(ended.body).success).toBe(true);
  expect(stale.body.code).not.toBe(ended.body.code);
  expect(stale.body.message).not.toBe(ended.body.message);
});
