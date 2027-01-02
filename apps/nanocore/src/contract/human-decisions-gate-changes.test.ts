// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { type Raised, raiseRestriction } from '../test-support/governed-change.js';

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** One person asks for a governed change, and it waits for a decision. */
function raise(requester: Person = team.owner): Promise<Raised> {
  return raiseRestriction(core, team.workspaceId, requester, team.owner);
}

function decide(
  { desk, turnId, approvalRequestId }: Raised,
  decision: 'granted' | 'denied',
  caller: Caller,
  requestId?: string
) {
  return core.call(
    'approval.respond',
    { workspaceId: team.workspaceId, threadId: desk, turnId, approvalRequestId, decision },
    caller,
    requestId
  );
}

function withdraw({ desk, approvalRequestId }: Raised, caller: Caller, requestId?: string) {
  return core.call(
    'pending-request.withdraw',
    { workspaceId: team.workspaceId, threadId: desk, pendingRequestId: approvalRequestId },
    caller,
    requestId
  );
}

function apply(
  { desk, approvalRequestId }: Raised,
  caller: Caller = team.owner.session,
  requestId?: string
) {
  return core.call(
    'workspace.resource-access-apply',
    {
      workspaceId: team.workspaceId,
      threadId: desk,
      approvalRequestId,
      confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    },
    caller,
    requestId
  );
}

async function read(threadId: string, { session }: Person): Promise<number> {
  const reply = await core.call(
    'thread.read',
    { workspaceId: team.workspaceId, threadId },
    session
  );
  return reply.status;
}

/** Whether the governed change is in effect, as another member observes it. */
async function inEffect({ target }: Raised): Promise<boolean> {
  const status = await read(target, team.member);
  expect([200, 403, 404]).toContain(status);
  return status !== 200;
}

/** Whether the request still waits for a person, as the administrator observes it. */
async function waits({ approvalRequestId }: Raised): Promise<boolean> {
  const { items } = ok(
    await core.call('attention.list', { workspaceId: team.workspaceId }, team.administrator.session)
  );
  return items.some(
    (item: { source: { approvalRequestId?: string } }) =>
      item.source.approvalRequestId === approvalRequestId
  );
}

/** The recorded decisions about one request, in the Thread that raised it. */
async function decisions({ desk, approvalRequestId }: Raised) {
  const { items } = ok(
    await core.call(
      'thread.items',
      { workspaceId: team.workspaceId, threadId: desk },
      team.owner.session
    )
  );
  return items.filter(
    (item: { type: string; approvalRequestId?: string }) =>
      item.type === 'approval-decision' && item.approvalRequestId === approvalRequestId
  );
}

async function removeMember({ userId }: Person): Promise<void> {
  const { workspaceId, owner } = team;
  const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
  const { revision } = items.find((item: { userId: string }) => item.userId === userId);
  ok(
    await core.call(
      'workspace.member-remove',
      { workspaceId, targetUserId: userId, expectedRevision: revision },
      owner.session
    )
  );
}

describe('a change that needs a human decision', () => {
  it('waits for the decision through a crash, and has no effect before it', async () => {
    // A-PRT-56, A-PRT-74
    const raised = await raise();
    await crash();
    expect(await waits(raised)).toBe(true);
    expect((await apply(raised)).status).toBe(409);
    expect(await waits(raised)).toBe(true);
    expect(await inEffect(raised)).toBe(false);
  });

  it('takes effect once, however often the granted change is applied', async () => {
    // A-PRT-58, A-PRT-59
    const raised = await raise();
    ok(await decide(raised, 'granted', team.owner.session));
    expect(await inEffect(raised), 'a grant alone changes nothing').toBe(false);
    const replies = await Promise.all([apply(raised), apply(raised), apply(raised)]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    expect(await inEffect(raised)).toBe(true);
    await crash();
    expect(await inEffect(raised)).toBe(true);
    expect((await apply(raised)).status).toBe(409);
  });

  it('A-PRT-105: answers the original apply after a lost reply without using the grant again', async () => {
    const raised = await raise();
    ok(await decide(raised, 'granted', team.owner.session));
    const requestId = randomUUID();
    const first = ok(await apply(raised, team.owner.session, requestId));
    await crash();
    expect(ok(await apply(raised, team.owner.session, requestId))).toEqual(first);
    expect((await apply(raised)).status).toBe(409);
    expect(await inEffect(raised)).toBe(true);
  });

  it('has no effect after a refusal', async () => {
    // A-PRT-57, A-PRT-74
    const raised = await raise();
    expect(ok(await decide(raised, 'denied', team.owner.session)).status).toBe('denied');
    expect((await apply(raised)).status).toBe(409);
    await crash();
    expect((await apply(raised)).status).toBe(409);
    expect(await inEffect(raised)).toBe(false);
  });

  it('has no effect when the configuration changed after the decision', async () => {
    // A-POL-34, A-POL-104
    const first = await raise();
    const second = await raise();
    ok(await decide(first, 'granted', team.owner.session));
    ok(await decide(second, 'granted', team.owner.session));
    ok(await apply(first));
    expect((await apply(second)).status).toBe(409);
    expect(await inEffect(second)).toBe(false);
  });
});

describe('the decision on a pending request', () => {
  it('belongs to the responsible person or an administrator, and to nobody else', async () => {
    // A-PRT-54, A-POL-62, A-POL-76, A-POL-78
    const { member, owner, outsider, administrator } = team;
    const raised = await raise();
    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace-readonly',
          workspaceIds: [team.workspaceId],
          ownerUserId: owner.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    for (const [who, caller] of [
      ['another member', member.session],
      ['a person outside the Workspace', outsider.session],
      ['a read-only Token of the responsible person', { authorization: `Bearer ${token}` }],
      ['no credential', {}],
    ] as const)
      for (const reply of [
        await decide(raised, 'granted', caller),
        await decide(raised, 'denied', caller),
        await withdraw(raised, caller),
      ])
        expect([401, 403, 404], `${who}: ${reply.raw}`).toContain(reply.status);
    expect(await waits(raised)).toBe(true);
    expect(await decisions(raised)).toEqual([]);

    expect(ok(await decide(raised, 'granted', administrator.session)).status).toBe('granted');
    // The record names the person who decided, not the person who asked.
    expect(await decisions(raised)).toMatchObject([
      { decision: 'granted', actor: { kind: 'user', id: administrator.userId } },
    ]);
  });

  it('is answered by a person, never by a full Workspace Token of that person', async () => {
    // A-POL-4: an agent principal never satisfies a human-only decision.
    const { owner, administrator, workspaceId } = team;
    const raised = await raise();
    const { token } = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: owner.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const bearer = { authorization: `Bearer ${token}` };
    for (const reply of [
      await decide(raised, 'granted', bearer),
      await decide(raised, 'denied', bearer),
    ])
      expect(reply.status, reply.raw).toBe(403);
    expect(await waits(raised)).toBe(true);
    expect(await decisions(raised)).toEqual([]);

    // A question is refused to the Token before it is looked up; the person gets the lookup.
    const answer = (caller: Caller) =>
      core.call(
        'question.answer',
        {
          workspaceId,
          threadId: raised.desk,
          userInputRequestId: `pr_${randomUUID()}`,
          answers: { q1: ['yes'] },
        },
        caller,
        randomUUID()
      );
    const byToken = await answer(bearer);
    expect(byToken.status, byToken.raw).toBe(403);
    expect(byToken.body.code).toBe('workspace_access_denied');
    const byPerson = await answer(owner.session);
    expect(byPerson.status, byPerson.raw).toBe(409);
    expect(byPerson.body.code, byPerson.raw).toBe('recovery_required');

    expect(ok(await decide(raised, 'denied', owner.session)).status).toBe('denied');
  });

  it('is recorded once when several answers arrive at the same time', async () => {
    // A-PRT-57
    const raised = await raise();
    const answers = (['granted', 'denied', 'granted', 'denied'] as const).map((decision) => ({
      decision,
      requestId: randomUUID(),
    }));
    const replies = await Promise.all(
      answers.map(({ decision, requestId }) =>
        decide(raised, decision, team.owner.session, requestId)
      )
    );
    const recorded = await decisions(raised);
    expect(recorded).toHaveLength(1);
    const [{ decision }] = recorded;
    for (const [index, reply] of replies.entries())
      if (answers[index]!.decision === decision && reply.status === 200)
        expect(reply.body.status).toBe(decision);
      else expect(reply.status, reply.raw).toBe(409);
    const winner = replies.findIndex(({ status }) => status === 200);
    expect(winner).toBeGreaterThanOrEqual(0);

    await crash();
    // The same answer again returns the recorded outcome. The opposite answer changes nothing.
    expect(
      ok(await decide(raised, decision, team.owner.session, answers[winner]!.requestId))
    ).toEqual(replies[winner]!.body);
    const opposite = decision === 'granted' ? 'denied' : 'granted';
    expect((await decide(raised, opposite, team.owner.session)).status).toBe(409);
    expect((await withdraw(raised, team.owner.session)).status).toBe(409);
    expect(await decisions(raised)).toEqual(recorded);
  });

  it.each(['another member', 'a former member', 'a person outside the Workspace'])(
    'is refused to %s who repeats the request of the person who decided',
    async (who) => {
      // A-PRT-54, A-PRT-57, A-POL-65: a used request identity is not authority.
      const { workspaceId, owner, member, outsider } = team;
      let caller = who === 'another member' ? member : outsider;
      const raised = await raise();
      const requestId = randomUUID();
      if (who === 'a former member') {
        caller = await openSession(core, 'leaver', 'sign-up');
        await joinWorkspace(core, workspaceId, owner, caller);
        expect(await read(raised.desk, caller)).toBe(200);
        await removeMember(caller);
      }
      const original = ok(await decide(raised, 'granted', owner.session, requestId));
      const reply = await decide(raised, 'granted', caller.session, requestId);
      expect([403, 404], reply.raw).toContain(reply.status);
      expect(reply.raw).not.toContain(original.title);
      expect(ok(await decide(raised, 'granted', owner.session, requestId))).toEqual(original);
    }
  );

  it('is never reported as refused, and never lost, when the process ends while people decide', async () => {
    // A-FLT-57, A-FLT-59
    const raised = await Promise.all(Array.from({ length: 12 }, () => raise()));
    const requestIds = raised.map(() => randomUUID());
    let settled = 0;
    const track = (request: Raised, requestId: string) =>
      decide(request, 'granted', team.owner.session, requestId)
        .catch(() => undefined)
        .finally(() => {
          settled += 1;
        });
    const firstWave = raised
      .slice(0, 6)
      .map((request, index) => track(request, requestIds[index]!));
    await Promise.race(firstWave);
    // Launch the second wave alongside shutdown; this client-side race cannot prove server-side overlap inside Core, so also verify at least one decision was admitted before or during shutdown.
    const secondWave = raised
      .slice(6)
      .map((request, index) => track(request, requestIds[index + 6]!));
    const inFlightAtStop = raised.length - settled;
    expect(inFlightAtStop).toBeGreaterThan(0);
    const [answered] = await Promise.all([Promise.all([...firstWave, ...secondWave]), core.stop()]);
    expect(answered.some((reply) => reply?.status === 200)).toBe(true);
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    await Promise.all(
      raised.map(async (request, index) => {
        const reply = answered[index];
        const recorded = await decisions(request);
        if (reply && reply.status < 500) {
          expect(reply.status, reply.raw).toBe(200);
          expect(recorded, 'an accepted decision').toHaveLength(1);
        }
        // Without a definite reply the outcome is unknown. The same request then settles it once.
        ok(await decide(request, 'granted', team.owner.session, requestIds[index]));
        expect(await decisions(request)).toHaveLength(1);
        expect(await waits(request)).toBe(false);
      })
    );
  });
});

describe('a pending request that ended without a decision', () => {
  /** An ended request stays ended: no person can resolve it and its change never applies. */
  async function expectEnded(raised: Raised) {
    for (const again of [false, true]) {
      if (again) await crash();
      await expect.poll(() => waits(raised), { timeout: 10_000 }).toBe(false);
      for (const { session } of [team.owner, team.administrator])
        expect((await decide(raised, 'granted', session)).status).toBeGreaterThanOrEqual(400);
      expect((await apply(raised)).status).toBeGreaterThanOrEqual(400);
      expect(await decisions(raised)).toEqual([]);
      expect(await inEffect(raised)).toBe(false);
    }
  }

  it('was withdrawn by the responsible person', async () => {
    // A-PRT-60, A-PRT-61
    const raised = await raise();
    expect(ok(await withdraw(raised, team.owner.session))).toMatchObject({
      state: 'ended',
      ending: 'withdrawn',
    });
    await expectEnded(raised);
  });

  it('belonged to a Thread that was archived, also after the Thread is active again', async () => {
    // A-PRT-61
    const { workspaceId, owner } = team;
    const raised = await raise();
    ok(await core.call('thread.archive', { workspaceId, threadId: raised.desk }, owner.session));
    expect(await waits(raised)).toBe(false);
    ok(
      await core.call(
        'thread.update',
        { workspaceId, threadId: raised.desk, status: 'active' },
        owner.session
      )
    );
    await expectEnded(raised);
  });

  it('came from a person who lost membership, also after that person joins again', async () => {
    // A-PRT-61, A-POL-34
    const { workspaceId, owner } = team;
    const guest = await openSession(core, 'guest', 'sign-up');
    await joinWorkspace(core, workspaceId, owner, guest);
    const raised = await raise(guest);
    await removeMember(guest);
    expect(
      (await decide(raised, 'granted', team.administrator.session)).status
    ).toBeGreaterThanOrEqual(400);
    await joinWorkspace(core, workspaceId, owner, guest);
    await expectEnded(raised);
  });
});
