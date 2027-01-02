// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { type ContentRead, writeWorkspaceContent } from '../test-support/workspace-content.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];

interface Member {
  readonly userId: string;
  readonly revision: number;
  readonly status: string;
  readonly isOwner: boolean;
}

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  content = await writeWorkspaceContent(core, team.workspaceId, team.owner);
  await core.stop();
});

beforeEach(async () => {
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** The active members of one Workspace; exactly one of them is the recorded owner. */
async function members(workspaceId: string, reader: Person): Promise<Member[]> {
  const { items } = ok(await core.call('workspace.member-list', { workspaceId }, reader.session));
  const active = items.filter(({ status }: Member) => status === 'active');
  const { ownerUserId } = ok(await core.call('workspace.read', { workspaceId }, reader.session));
  expect(active.filter(({ isOwner }: Member) => isOwner)).toMatchObject([{ userId: ownerUserId }]);
  return active;
}

async function ownerOf(workspaceId: string, reader: Person): Promise<string> {
  return (await members(workspaceId, reader)).find(({ isOwner }) => isOwner)!.userId;
}

async function registryRevision(workspaceId: string): Promise<number> {
  const { items } = ok(await core.call('workspace.list', {}, team.administrator.session));
  return items.find((item: { workspace: { id: string } }) => item.workspace.id === workspaceId)
    .registryRevision;
}

function transfer(target: Person, revision: number): Promise<Reply> {
  return core.call(
    'workspace.ownership-transfer',
    {
      workspaceId: team.workspaceId,
      targetUserId: target.userId,
      expectedRegistryRevision: revision,
    },
    team.owner.session
  );
}

/** The current membership revision of one person; a removal names the revision that it was decided for. */
async function membershipRevision({ userId }: Person): Promise<number> {
  const active = await members(team.workspaceId, team.administrator);
  return active.find((item) => item.userId === userId)!.revision;
}

function removeMember({ userId }: Person, expectedRevision: number): Promise<Reply> {
  const { workspaceId, administrator } = team;
  return core.call(
    'workspace.member-remove',
    { workspaceId, targetUserId: userId, expectedRevision },
    administrator.session
  );
}

describe('every Workspace', () => {
  it('starts with the person who created it as its only member, also after a crash', async () => {
    // A-IDN-22, A-STO-57
    const { owner, outsider } = team;
    const { id } = ok(await core.call('workspace.create', { name: 'New' }, owner.session));
    const { items } = ok(await core.call('workspace.list', {}, outsider.session));
    // The personal Workspace came with the account.
    expect(items).toHaveLength(1);
    const personalId = items[0].workspace.id;
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      for (const [workspaceId, person] of [
        [id, owner],
        [personalId, outsider],
      ] as const)
        expect(await members(workspaceId, person)).toMatchObject([
          { userId: person.userId, isOwner: true },
        ]);
    }
  });

  it('keeps its owner when that person leaves or is removed', async () => {
    // A-IDN-22
    const { workspaceId, owner } = team;
    const revision = await membershipRevision(owner);
    const left = await core.call(
      'workspace.leave',
      { workspaceId, expectedRevision: revision },
      owner.session
    );
    expect(left.status, left.raw).toBe(409);
    const removed = await removeMember(owner, revision);
    expect(removed.status, removed.raw).toBe(409);
    expect(await ownerOf(workspaceId, owner)).toBe(owner.userId);
  });

  it('keeps its identity and content when its ownership moves to another member', async () => {
    // A-IDN-22, A-IDN-26, A-STO-1
    const { workspaceId, owner, member, outsider } = team;
    const revision = await registryRevision(workspaceId);
    const refused = await transfer(outsider, revision);
    expect(refused.status, refused.raw).toBeGreaterThanOrEqual(400);
    expect(await ownerOf(workspaceId, owner)).toBe(owner.userId);

    ok(await transfer(member, revision));
    // The decision was made for one revision; it does not apply to a later one.
    const stale = await transfer(owner, revision);
    expect(stale.status, stale.raw).toBeGreaterThanOrEqual(400);
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect(await ownerOf(workspaceId, member)).toBe(member.userId);
      for (const { session } of [owner, member])
        for (const { name, operation, input, marker } of content)
          expect((await core.call(operation, input, session)).raw, name).toContain(marker);
    }
  });

  it('has an active owner whichever of a transfer and a removal of the same person is first', async () => {
    // A-IDN-22, A-FLT-58, A-STO-14
    const { workspaceId, owner, member, administrator } = team;
    const revision = await registryRevision(workspaceId);
    const membership = await membershipRevision(member);
    const replies = await Promise.all([
      transfer(member, revision),
      removeMember(member, membership),
    ]);
    expect(replies.filter(({ status }) => status === 200)).toHaveLength(1);
    const [transferred, removed] = replies;
    const transferWon = transferred.status === 200;
    if (transferWon) {
      expect(removed.status, removed.raw).toBe(409);
      expect(removed.body.code).toBe('owner_transfer_required');
    } else {
      expect(transferred.status, transferred.raw).toBe(403);
      expect(transferred.body.code).toBe('workspace_access_denied');
    }
    expect(await ownerOf(workspaceId, administrator)).toBe(
      transferWon ? member.userId : owner.userId
    );

    // Exercise the opposite serialization order on a second Workspace so both guards run every time.
    const secondId = ok(await core.call('workspace.create', { name: 'Second' }, owner.session))
      .id as string;
    await joinWorkspace(core, secondId, owner, member);
    const secondRev = await registryRevision(secondId);
    const secondMemberRev = (await members(secondId, administrator)).find(
      (item) => item.userId === member.userId
    )!.revision;
    if (transferWon) {
      ok(
        await core.call(
          'workspace.member-remove',
          { workspaceId: secondId, targetUserId: member.userId, expectedRevision: secondMemberRev },
          administrator.session
        )
      );
      const lateTransfer = await core.call(
        'workspace.ownership-transfer',
        { workspaceId: secondId, targetUserId: member.userId, expectedRegistryRevision: secondRev },
        owner.session
      );
      expect(lateTransfer.status, lateTransfer.raw).toBe(403);
      expect(lateTransfer.body.code).toBe('workspace_access_denied');
      expect(await ownerOf(secondId, administrator)).toBe(owner.userId);
    } else {
      ok(
        await core.call(
          'workspace.ownership-transfer',
          {
            workspaceId: secondId,
            targetUserId: member.userId,
            expectedRegistryRevision: secondRev,
          },
          owner.session
        )
      );
      const lateRemove = await core.call(
        'workspace.member-remove',
        { workspaceId: secondId, targetUserId: member.userId, expectedRevision: secondMemberRev },
        administrator.session
      );
      expect(lateRemove.status, lateRemove.raw).toBe(409);
      expect(lateRemove.body.code).toBe('owner_transfer_required');
      expect(await ownerOf(secondId, administrator)).toBe(member.userId);
    }
  });

  it('tells an administrator Token that ownership transfer requires a signed-in person, while keeping a missing Workspace general', async () => {
    const { workspaceId, member, administrator } = team;
    const issued = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    ) as { token: string };
    const adminToken = { authorization: `Bearer ${issued.token}` };
    const currentOwner = await ownerOf(workspaceId, administrator);
    const targetUserId = currentOwner === member.userId ? team.owner.userId : member.userId;
    const revision = await registryRevision(workspaceId);

    const onRealWorkspace = await core.call(
      'workspace.ownership-transfer',
      { workspaceId, targetUserId, expectedRegistryRevision: revision },
      adminToken
    );
    expect(onRealWorkspace).toMatchObject({
      status: 403,
      body: {
        code: 'human_session_required',
        message:
          'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.',
      },
    });
    expect(await ownerOf(workspaceId, administrator)).toBe(currentOwner);

    const onMissingWorkspace = await core.call(
      'workspace.ownership-transfer',
      {
        workspaceId: 'ws_00000000-0000-7000-8000-00000000dead',
        targetUserId,
        expectedRegistryRevision: revision,
      },
      adminToken
    );
    expect(onMissingWorkspace).toMatchObject({
      status: 403,
      body: { code: 'workspace_access_denied' },
    });
  });
});
