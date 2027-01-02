// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  MOVABLE_CLOCK,
  ok,
  openSession,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type Answer,
  askAround,
  closeAgents,
  connectAgent,
  issueToken,
} from '../test-support/outside-agent.js';
import { dailyBackupIsMade } from '../test-support/outside-host.js';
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
  const core = await startWithBackup(team.dataRoot);
  content = await writeWorkspaceContent(core, team.workspaceId, team.owner);
  await core.stop();
}, 60_000);

afterAll(async () => {
  await closeAgents();
  await disposeCores();
});

/**
 * Starts Core and waits until the Workspace has its backup of the day, because the Workspace refuses
 * changes while Core makes it. The copies of the seed have one already, unless the day has changed.
 */
async function startWithBackup(dataRoot: string, clock = {}): Promise<Core> {
  const day = new Date().toISOString().slice(0, 10);
  const core = await startCore({ dataRoot, mode: 'server', ...clock });
  await dailyBackupIsMade(core, team, day);
  return core;
}

/** Starts one case on its own copy of the same deployment. */
async function openDeployment(clock = {}): Promise<Core> {
  return startWithBackup(await copyRoot(team.dataRoot), clock);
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
  const workspace = await core.call('workspace.read', { workspaceId: team.workspaceId }, caller);
  expect([workspace.status, workspace.raw.includes('"Shared"')]).toEqual([200, true]);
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
      name: 'the Workspace',
      reply: await core.call('workspace.read', { workspaceId }, caller),
    },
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
    expect(reply.raw, name).not.toContain('"Shared"');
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
    await expectAccess(core, { authorization: `Bearer ${revoked.token}` });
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
    const core = await openDeployment(MOVABLE_CLOCK);
    const { administrator, member, workspaceId } = team;
    const lifetimeMs = 600_000;
    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: member.userId,
          expiresAt: new Date(core.now() + lifetimeMs).toISOString(),
        },
        administrator.session
      )
    );
    const bearer = { authorization: `Bearer ${token}` };
    await expectAccess(core, bearer);
    await core.passTime(lifetimeMs);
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

describe('access that ends while requests are on their way', () => {
  const NEW_NAME = 'Renamed afterwards';
  /** What a person asks who may read the Workspace, and what an answer then holds. */
  const DATA = ['workspace.read', 'workspace.list', 'app.search', 'guide'];
  const DISCOVERY = ['search', 'describe'];

  type Ending = (core: Core, tokenId: string) => Promise<unknown>;
  const leaves: Ending = (core) => removeMember(core, team.workspaceId, team.owner, team.member);
  const isDisabled: Ending = async (core) =>
    ok(
      await core.call(
        'user.disable',
        { targetUserId: team.member.userId },
        team.administrator.session
      )
    );
  const losesTheToken: Ending = async (core, id) =>
    ok(await core.call('credential.revoke', { kind: 'access-token', id }, team.member.session));
  const losesAdministration: Ending = async (core) =>
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: team.setup.record.tokenId },
        team.administrator.session
      )
    );
  const archives: Ending = async (core) =>
    ok(await core.call('workspace.archive', { workspaceId: team.workspaceId }, team.owner.session));

  it.each([
    { event: 'a member is removed', end: leaves, ended: [...DATA, ...DISCOVERY] },
    { event: 'a User is disabled', end: isDisabled, ended: [...DATA, ...DISCOVERY] },
    { event: 'a Token is revoked', end: losesTheToken, ended: [...DATA, ...DISCOVERY] },
    { event: 'a Workspace is archived', end: archives, ended: DISCOVERY },
    {
      event: 'an administrator is none any more',
      end: losesAdministration,
      ended: DATA.slice(0, 3),
    },
  ])('counts for every request that is sent after it: $event', async ({ end, ended }) => {
    // A-POL-23, A-IDN-24, A-IDN-28, A-STO-14
    const core = await openDeployment();
    const { administrator, member, owner, workspaceId } = team;
    const { id: threadId } = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Log', visibility: 'workspace' },
        owner.session
      )
    );
    const isAdministrator = end === losesAdministration;
    const { token, tokenId } = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const caller = isAdministrator ? administrator.session : { authorization: `Bearer ${token}` };
    const over = async (operation: string, input: object) =>
      (await core.call(operation, { ...input }, caller)).raw;
    const agent = await connectAgent(core, token);
    const tell = (tool: string, input: Record<string, unknown> = {}) =>
      agent.use(tool, input).then(({ texts }) => texts.join(), String);

    let messages = 0;
    const questions: Record<string, () => Promise<string>> = {
      'workspace.read': () => over('workspace.read', { workspaceId }),
      'workspace.list': () => over('workspace.list', {}),
      'app.search': () => over('app.search', { query: 'shared' }),
      append: async () => {
        const text = `Message ${++messages}.`;
        const input = { workspaceId, threadId, text };
        const { status } = await core.call('thread.message-append', input, caller, randomUUID());
        return status < 300 ? `accepted ${text}` : `refused ${text}`;
      },
      ...(isAdministrator
        ? {}
        : {
            guide: () => tell('openkit_guide'),
            search: () => tell('openkit_search', { query: 'goal.create' }),
            describe: () => tell('openkit_describe', { operation: 'goal.create' }),
          }),
    };
    const { before, overlapping, after } = await askAround(
      questions,
      () => end(core, tokenId),
      async () => {
        if (end !== archives)
          ok(await core.call('workspace.update', { workspaceId, name: NEW_NAME }, owner.session));
      }
    );

    const words = (name: string) => (DISCOVERY.includes(name) ? '"id":"goal.create"' : '"Shared"');
    const told = (answers: Answer[]) =>
      new Set(answers.flatMap(({ name, text }) => (text.includes(words(name)) ? name : [])));
    expect([...told(before)]).toEqual(expect.arrayContaining(ended));
    expect([...told(after)].filter((name) => ended.includes(name))).toEqual([]);
    // Nothing that was written after the end is told, also not by an answer that was on its way.
    expect([...overlapping, ...after].filter(({ text }) => text.includes(NEW_NAME))).toEqual([]);

    const written = (answers: Answer[], outcome: string) =>
      answers.flatMap(({ name, text }) =>
        name === 'append' && text.startsWith(outcome) ? text.slice(outcome.length + 1) : []
      );
    expect(written(before, 'accepted').length).toBeGreaterThan(0);
    expect(written(after, 'refused').length).toBeGreaterThan(0);
    expect(written(after, 'accepted')).toEqual([]);
    const { items } = ok(
      await core.call('thread.items', { workspaceId, threadId, limit: 100_000 }, owner.session)
    );
    expect(items.map(({ text }: { text: string }) => text).sort()).toEqual(
      [...before, ...overlapping].flatMap((answer) => written([answer], 'accepted')).sort()
    );
  });

  it('cuts a Knowledge export that is still being sent', async () => {
    // A-IDN-28
    const core = await openDeployment();
    const { administrator, member, owner, workspaceId } = team;
    // Far more than what the connection keeps on its way by itself.
    for (let index = 0; index < 16; index += 1)
      ok(
        await core.call(
          'knowledge.source.register',
          {
            workspaceId,
            kind: 'document',
            title: `Interview ${index}`,
            content: `${index} `.repeat(500_000),
          },
          owner.session
        )
      );
    const { token, tokenId } = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const open = async () => {
      const path = `/api/app/operations/knowledge.package.export?workspaceId=${workspaceId}`;
      const response = await fetch(`${core.baseUrl}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      return response.body!.getReader();
    };
    const rest = async (reader: Awaited<ReturnType<typeof open>>) => {
      for (;;) {
        const { done } = await reader.read();
        if (done) return 'whole';
      }
    };
    expect(await rest(await open())).toBe('whole');

    const reader = await open();
    const first = await reader.read();
    expect(first.value?.length).toBeGreaterThan(0);
    await losesTheToken(core, tokenId);
    await expect(rest(reader)).rejects.toThrow();
  });
});
