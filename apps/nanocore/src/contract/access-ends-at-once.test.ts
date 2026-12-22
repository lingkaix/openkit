// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ContentRead,
  importFile,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];

beforeAll(async () => {
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  content = await writeWorkspaceContent(core, team.workspaceId, team.owner);
  await core.stop();
});

afterAll(disposeCores);

/** Starts one case on its own copy of the same deployment. */
async function openDeployment(): Promise<Core> {
  return startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
}

/** Ends the process as a crash does and starts the same deployment again. */
async function crashAndRestart(core: Core): Promise<Core> {
  await core.kill();
  return startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** Requires that a caller reads every piece of shared content and can add to it. */
async function expectAccess(core: Core, caller: Caller, reads = content): Promise<void> {
  for (const { name, operation, input, marker } of reads) {
    const reply = await core.call(operation, input, caller);
    expect([reply.status, reply.raw.includes(marker)], name).toEqual([200, true]);
  }
  ok(await core.call('thread.create', { workspaceId: team.workspaceId, name: 'New work' }, caller));
}

/** Requires that a caller reads nothing, changes nothing and learns nothing about the Workspace. */
async function expectNoAccess(
  core: Core,
  caller: Caller,
  refusals: number[],
  reads = content
): Promise<void> {
  const { workspaceId } = team;
  const replies = [
    ...(await Promise.all(
      reads.map(async ({ name, operation, input }) => ({
        name,
        reply: await core.call(operation, input, caller),
      }))
    )),
    {
      name: 'a new Thread',
      reply: await core.call('thread.create', { workspaceId, name: 'Refused work' }, caller),
    },
    {
      name: 'a new file',
      reply: await importFile(core, workspaceId, { title: 'Refused', bytes: 'Refused' }, caller),
    },
    {
      name: 'the member list',
      reply: await core.call('workspace.member-list', { workspaceId }, caller),
    },
  ];
  for (const { name, reply } of replies) {
    expect(refusals, `${name}: ${reply.raw}`).toContain(reply.status);
    for (const { marker } of reads) expect(reply.raw, name).not.toContain(marker);
  }
  const listed = await core.call('workspace.list', {}, caller);
  expect(listed.raw).not.toContain(workspaceId);
  expect(listed.raw).not.toContain('"Shared"');
}

describe('access ends with the fact that granted it', () => {
  it('refuses a removed member from the next request on and keeps everyone else', async () => {
    // A-POL-23, A-POL-26, A-IDN-19, A-IDN-24
    let core = await openDeployment();
    const { workspaceId, owner, member } = team;
    await expectAccess(core, member.session);
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const membership = items.find((item: { userId: string }) => item.userId === member.userId);
    ok(
      await core.call(
        'workspace.member-remove',
        { workspaceId, targetUserId: member.userId, expectedRevision: membership.revision },
        owner.session
      )
    );

    await expectNoAccess(core, member.session, [403]);
    await expectAccess(core, owner.session);
    core = await crashAndRestart(core);
    await expectNoAccess(core, member.session, [403]);
    await expectAccess(core, owner.session);

    // Only a new explicit admission restores the membership.
    await joinWorkspace(core, workspaceId, owner, member);
    await expectAccess(core, member.session);
  });

  it('refuses a member who left', async () => {
    // A-IDN-19, A-POL-26
    let core = await openDeployment();
    const { workspaceId, owner, member } = team;
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const membership = items.find((item: { userId: string }) => item.userId === member.userId);
    ok(
      await core.call(
        'workspace.leave',
        { workspaceId, expectedRevision: membership.revision },
        member.session
      )
    );
    await expectNoAccess(core, member.session, [403]);
    core = await crashAndRestart(core);
    await expectNoAccess(core, member.session, [403]);
    await expectAccess(core, owner.session);
  });

  it('gives an invited person nothing before that person accepts', async () => {
    // A-IDN-20, A-POL-26
    const core = await openDeployment();
    const { workspaceId, owner, outsider } = team;
    ok(
      await core.call(
        'workspace.invitation-create',
        { workspaceId, inviteeEmail: outsider.email },
        owner.session
      )
    );
    await expectNoAccess(core, outsider.session, [403]);
  });

  it('refuses every session and Token of a disabled User', async () => {
    // A-IDN-6, A-IDN-18
    let core = await openDeployment();
    const { administrator, member, owner, workspaceId } = team;
    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: member.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const bearer = { authorization: `Bearer ${token}` };
    await expectAccess(core, bearer);
    ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));

    for (const caller of [member.session, bearer]) await expectNoAccess(core, caller, [401, 403]);
    await expect(openSession(core, 'member')).rejects.toThrow(/^sign-in 4\d\d/);
    core = await crashAndRestart(core);
    for (const caller of [member.session, bearer]) await expectNoAccess(core, caller, [401, 403]);
    await expect(openSession(core, 'member')).rejects.toThrow(/^sign-in 4\d\d/);
    await expectAccess(core, owner.session);
  });

  it('refuses a revoked Token and keeps the other credentials of its owner', async () => {
    // A-IDN-28, A-POL-79
    let core = await openDeployment();
    const { administrator, member, workspaceId } = team;
    const issue = async () =>
      ok(
        await core.call(
          'token.create',
          {
            scope: 'workspace',
            workspaceIds: [workspaceId],
            ownerUserId: member.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          administrator.session
        )
      );
    const revoked = await issue();
    const kept = await issue();
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: revoked.record.tokenId },
        member.session
      )
    );
    for (const round of ['at once', 'after a crash']) {
      await expectNoAccess(core, { authorization: `Bearer ${revoked.token}` }, [401]);
      await expectAccess(core, { authorization: `Bearer ${kept.token}` });
      await expectAccess(core, member.session);
      if (round === 'at once') core = await crashAndRestart(core);
    }
  });

  it('refuses an ended Web session and keeps the other sessions of that person', async () => {
    // A-IDN-28
    let core = await openDeployment();
    const { member } = team;
    const ended = await openSession(core, 'member');
    const current = ok(await core.call('credential.list', {}, ended.session)).items.find(
      (item: { kind: string; current?: boolean }) => item.kind === 'auth-session' && item.current
    );
    await expectAccess(core, ended.session);
    ok(
      await core.call('credential.revoke', { kind: 'auth-session', id: current.id }, member.session)
    );
    await expectNoAccess(core, ended.session, [401]);
    await expectAccess(core, member.session);
    core = await crashAndRestart(core);
    await expectNoAccess(core, ended.session, [401]);
    await expectAccess(core, member.session);
  });

  it('refuses an expired Token', async () => {
    // A-IDN-28, A-POL-79
    const core = await openDeployment();
    const { administrator, member, workspaceId } = team;
    const expiresAt = Date.now() + 3000;
    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: member.userId,
          expiresAt: new Date(expiresAt).toISOString(),
        },
        administrator.session
      )
    );
    const bearer = { authorization: `Bearer ${token}` };
    const [first] = content;
    ok(await core.call(first!.operation, first!.input, bearer));
    await new Promise((resolve) => setTimeout(resolve, expiresAt - Date.now() + 50));
    await expectNoAccess(core, bearer, [401]);
  });

  it('closes the Knowledge of the Workspace to a removed member and to the Token of that person', async () => {
    // A-POL-23, A-POL-26, A-IDN-19
    let core = await openDeployment();
    const { administrator, member, owner, workspaceId } = team;
    const knowledge = await writeKnowledge(core, workspaceId, owner);
    const issued = {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      ownerUserId: member.userId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const { token } = ok(await core.call('token.create', issued, administrator.session));
    const callers = [member.session, { authorization: `Bearer ${token}` }];
    for (const caller of callers) await expectAccess(core, caller, knowledge);
    await removeMember(core, workspaceId, owner, member);

    for (const restarted of [false, true]) {
      if (restarted) core = await crashAndRestart(core);
      for (const caller of callers) await expectNoAccess(core, caller, [401, 403], knowledge);
      await expectAccess(core, owner.session, knowledge);
    }
  });
});
