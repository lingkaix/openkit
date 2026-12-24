// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { type Raised, raiseRestriction } from '../test-support/governed-change.js';

afterEach(stopCaseCores);

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
/** A second Workspace, in which the administrator is also an ordinary member. */
let joinedId: string;
/** A decision that waits for the owner in each Workspace, and one that the administrator asked for. */
let foreign: Raised;
let own: Raised;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { owner, member, administrator } = team;
  joinedId = ok(await core.call('workspace.create', { name: 'Joined' }, owner.session)).id;
  await joinWorkspace(core, joinedId, owner, administrator);
  await joinWorkspace(core, joinedId, owner, member);
  foreign = await raiseRestriction(core, joinedId, owner);
  own = await raiseRestriction(core, joinedId, administrator, owner);
  await core.stop();
});

afterAll(disposeCores);

async function resume(): Promise<void> {
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
}

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** Ends the Token from which the Web session of the administrator has its administrator authority. */
async function revokeAuthority(): Promise<void> {
  const { administrator, setup } = team;
  ok(
    await core.call(
      'credential.revoke',
      { kind: 'access-token', id: setup.record.tokenId },
      administrator.session
    )
  );
}

function decide({ desk, turnId, approvalRequestId }: Raised, caller: Caller) {
  return core.call(
    'approval.respond',
    { workspaceId: joinedId, threadId: desk, turnId, approvalRequestId, decision: 'granted' },
    caller
  );
}

function apply({ desk, approvalRequestId }: Raised, caller: Caller) {
  return core.call(
    'workspace.resource-access-apply',
    {
      workspaceId: joinedId,
      threadId: desk,
      approvalRequestId,
      confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    },
    caller
  );
}

/** The requests that wait for this caller. */
async function waiting(caller: Caller): Promise<string[]> {
  const { items } = ok(await core.call('attention.list', { workspaceId: joinedId }, caller));
  return items.flatMap(
    ({ source }: { source: { approvalRequestId?: string } }) => source.approvalRequestId ?? []
  );
}

describe('administrator authority', () => {
  it('reaches every Workspace and every waiting decision while its credential is current', async () => {
    // A-POL-74, A-POL-76
    await resume();
    const { workspaceId, owner, administrator } = team;
    ok(await core.call('workspace.read', { workspaceId }, administrator.session));
    expect(await waiting(administrator.session)).toEqual(
      expect.arrayContaining([foreign.approvalRequestId, own.approvalRequestId])
    );
    ok(await decide(foreign, administrator.session));
    // It is not a membership.
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    expect(items.map(({ userId }: { userId: string }) => userId)).not.toContain(
      administrator.userId
    );
  });

  it('leaves only the memberships of that person when its credential is revoked, also after a crash', async () => {
    // A-POL-60, A-POL-80, A-POL-54, A-IDN-28
    await resume();
    const { workspaceId, member, administrator } = team;
    const { session } = administrator;
    await revokeAuthority();
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      const listed = await core.call('workspace.list', {}, session);
      expect(
        ok(listed).items.map((item: { workspace: { id: string } }) => item.workspace.id)
      ).toContain(joinedId);
      expect(listed.raw).not.toContain(workspaceId);
      expect(listed.raw).not.toContain('"Shared"');
      expect(await waiting(session)).not.toContain(foreign.approvalRequestId);
      for (const [operation, input] of [
        ['workspace.read', { workspaceId }],
        ['thread.list', { workspaceId }],
        ['attention.list', { workspaceId }],
        ['user.disable', { targetUserId: member.userId }],
        ['audit.server-list', {}],
        [
          'token.create',
          {
            scope: 'server-admin',
            workspaceIds: [],
            ownerUserId: administrator.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      ] as const) {
        const reply = await core.call(operation, input, session);
        expect(reply.status, `${operation}: ${reply.raw}`).toBe(403);
      }
      const reply = await decide(foreign, session);
      expect([403, 404], reply.raw).toContain(reply.status);
    }
    ok(await core.call('workspace.read', { workspaceId: joinedId }, member.session));
  });

  it('does not carry over to a change that was approved before the revocation', async () => {
    // A-POL-65, A-POL-34
    await resume();
    const { member, administrator } = team;
    ok(await decide(own, administrator.session));
    await revokeAuthority();
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      const reply = await apply(own, administrator.session);
      expect(reply.status, reply.raw).toBeGreaterThanOrEqual(400);
      ok(
        await core.call(
          'thread.read',
          { workspaceId: joinedId, threadId: own.target },
          member.session
        )
      );
    }
  });
});
