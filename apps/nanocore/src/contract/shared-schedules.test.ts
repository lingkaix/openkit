// openkit-test-platform: posix

import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  MOVABLE_CLOCK,
  ok,
  openSession,
  type Person,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  firstRun,
  openWorkers,
  scheduleWork,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { readExport } from '../test-support/workspace-content.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const LIMITED_THREAD_TEXT =
  'You cannot start this schedule or change its instruction or its Thread, because you cannot read its Thread. You can pause it, change its times, or delete it.';
const MEMBER_REQUIRED_TO_START_TEXT =
  'Only an active member of this Workspace can start a schedule, because its runs use the rights of that member.';
const RUNNING_FOR_OTHER_TEXT =
  'This schedule runs for another person. Pause it first, then change it, and then start it again.';

const inTime = (ms: number) => new Date(Date.now() + ms).toISOString();
const tomorrow = () => inTime(86_400_000);
const expiresLater = () => inTime(3_600_000);

async function openServerOnly(): Promise<Core> {
  const dataRoot = await copyRoot(seed.team.dataRoot);
  return startCore({ dataRoot, mode: 'server', identified: true });
}

async function listed(core: Core, automationId: string, caller: Caller) {
  const { items } = ok(await core.call('automation.list', {}, caller));
  return items.find(({ id }: { id: string }) => id === automationId);
}

async function issueToken(
  core: Core,
  administrator: Person,
  ownerUserId: string,
  scope: 'server-admin' | 'workspace',
  workspaceIds?: readonly string[]
): Promise<{ readonly tokenId: string; readonly caller: Caller }> {
  const issued = ok(
    await core.call(
      'token.create',
      {
        scope,
        ownerUserId,
        expiresAt: expiresLater(),
        ...(workspaceIds ? { workspaceIds } : {}),
      },
      administrator.session
    )
  );
  return {
    tokenId: issued.record.tokenId as string,
    caller: { authorization: `Bearer ${issued.token as string}` },
  };
}

async function revokeToken(core: Core, caller: Caller, tokenId: string): Promise<void> {
  ok(await core.call('credential.revoke', { kind: 'access-token', id: tokenId }, caller));
}

async function listAuditActions(core: Core, workspaceId: string, caller: Caller) {
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 100 }, caller)
  );
  return auditEvents as readonly {
    readonly action: string;
    readonly resource: string;
    readonly actor?: { readonly kind: string; readonly id: string } | null;
    readonly authentication?: { readonly credentialKind?: string } | null;
    readonly summary?: string;
  }[];
}

describe('shared schedules', () => {
  describe('with a joined administrator', () => {
    let core: Core;
    beforeAll(async () => {
      const { workspaceId, owner, administrator } = seed.team;
      core = await openServerOnly();
      await joinWorkspace(core, workspaceId, owner, administrator);
    });
    afterAll(async () => {
      await core?.stop();
    });

    it('Case 1: lets a signed-in administrator or presented administrator Token manage and start another person schedule, while an ordinary or revoked Token cannot', async () => {
      // A-POL-74, A-POL-75, A-POL-79, A-POL-80
      const { workspaceId, member, administrator } = seed.team;
      const adminBearer = await issueToken(
        core,
        administrator,
        administrator.userId,
        'server-admin'
      );
      const ordinaryBearer = await issueToken(
        core,
        administrator,
        administrator.userId,
        'workspace',
        [workspaceId]
      );
      const revokedAdminBearer = await issueToken(
        core,
        administrator,
        administrator.userId,
        'server-admin'
      );
      await revokeToken(core, administrator.session, revokedAdminBearer.tokenId);

      // Sub-case A: signed-in administrator pauses, edits, starts, and deletes member's schedule.
      const a = await scheduleWork(core, workspaceId, member, tomorrow());
      const aListed = await listed(core, a.automationId, administrator.session);
      expect(aListed).toMatchObject({
        id: a.automationId,
        responsibleUserId: member.userId,
        runsForUserId: member.userId,
        status: 'active',
      });

      // Ordinary workspace Token held by the same administrator cannot edit, start, or delete.
      const ordinaryEdit = await core.call(
        'automation.update',
        {
          automationId: a.automationId,
          expectedRevision: aListed.revision,
          prompt: 'Ordinary edit.',
        },
        ordinaryBearer.caller
      );
      expect(ordinaryEdit.status).toBe(403);
      const ordinaryDelete = await core.call(
        'automation.delete',
        { automationId: a.automationId },
        ordinaryBearer.caller
      );
      expect(ordinaryDelete.status).toBe(403);

      // Revoked admin Token cannot act at all.
      const revokedPause = await core.call(
        'automation.update',
        { automationId: a.automationId, expectedRevision: aListed.revision, status: 'paused' },
        revokedAdminBearer.caller
      );
      expect(revokedPause.status).toBe(401);

      // Signed-in administrator pauses, edits, starts, and deletes.
      const paused = ok(
        await core.call(
          'automation.update',
          { automationId: a.automationId, expectedRevision: aListed.revision, status: 'paused' },
          administrator.session
        )
      );
      expect(paused.status).toBe('paused');
      expect(paused.runsForUserId).toBeNull();
      const edited = ok(
        await core.call(
          'automation.update',
          {
            automationId: a.automationId,
            expectedRevision: paused.revision,
            prompt: 'Admin text.',
          },
          administrator.session
        )
      );
      expect(edited.prompt).toBe('Admin text.');
      const started = ok(
        await core.call(
          'automation.update',
          {
            automationId: a.automationId,
            expectedRevision: edited.revision,
            status: 'active',
            scheduledAt: tomorrow(),
          },
          administrator.session
        )
      );
      expect(started.status).toBe('active');
      expect(started.revision).toBe(edited.revision + 1);
      expect(started.responsibleUserId).toBe(member.userId);
      expect(started.runsForUserId).toBe(administrator.userId);
      expect(
        (
          await core.call(
            'automation.delete',
            { automationId: a.automationId },
            administrator.session
          )
        ).status
      ).toBe(204);

      // Sub-case B: presented administrator Token pauses, edits, starts, and deletes another schedule.
      const b = await scheduleWork(core, workspaceId, member, tomorrow());
      const bListed = await listed(core, b.automationId, adminBearer.caller);
      const bPaused = ok(
        await core.call(
          'automation.update',
          { automationId: b.automationId, expectedRevision: bListed.revision, status: 'paused' },
          adminBearer.caller
        )
      );
      const bEdited = ok(
        await core.call(
          'automation.update',
          {
            automationId: b.automationId,
            expectedRevision: bPaused.revision,
            prompt: 'Bearer edit.',
          },
          adminBearer.caller
        )
      );
      const bStarted = ok(
        await core.call(
          'automation.update',
          {
            automationId: b.automationId,
            expectedRevision: bEdited.revision,
            status: 'active',
            scheduledAt: tomorrow(),
          },
          adminBearer.caller
        )
      );
      expect(bStarted.status).toBe('active');
      expect(bStarted.responsibleUserId).toBe(member.userId);
      expect(bStarted.runsForUserId).toBe(administrator.userId);
      expect(
        (await core.call('automation.delete', { automationId: b.automationId }, adminBearer.caller))
          .status
      ).toBe(204);

      // Audit records actor and authentication kind for both session and token acts.
      const events = await listAuditActions(core, workspaceId, administrator.session);
      expect(
        events.some(
          (e) =>
            e.action === 'automation.delete' &&
            e.resource === `automation:${a.automationId}` &&
            e.actor?.id === administrator.userId &&
            e.authentication?.credentialKind === 'session'
        )
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.action === 'automation.delete' &&
            e.resource === `automation:${b.automationId}` &&
            e.actor?.id === administrator.userId &&
            e.authentication?.credentialKind === 'token'
        )
      ).toBe(true);
    });

    it('requires ordinary Turn authority for the proposed target even when the starter reads it', async () => {
      // A-POL-30, A-POL-75, A-POL-80
      const { workspaceId, owner, member, administrator } = seed.team;
      const { automationId, threadId } = await scheduleWork(core, workspaceId, member, tomorrow());
      await restrictThread(core, workspaceId, owner, {
        target: threadId,
        readers: [owner, member, administrator],
        actions: ['thread.read'],
      });
      const start = { status: 'active', scheduledAt: tomorrow() };
      for (const person of [administrator, member]) {
        const { revision } = await listed(core, automationId, person.session);
        expect(
          (
            await core.call(
              'automation.update',
              { automationId, expectedRevision: revision, ...start },
              person.session
            )
          ).status
        ).toBe(403);
      }
      const other = await scheduleWork(core, workspaceId, member, tomorrow());
      const otherInitial = await listed(core, other.automationId, member.session);
      const move = {
        automationId: other.automationId,
        expectedRevision: otherInitial.revision,
        threadId,
      };
      for (const request of [{ ...move, ...start }, move]) {
        expect((await core.call('automation.update', request, member.session)).status).toBe(403);
        expect(await listed(core, other.automationId, member.session)).toMatchObject({
          revision: otherInitial.revision,
          threadId: other.threadId,
          status: 'active',
        });
      }
      expect(
        ok(await core.call('automation.update', { ...move, status: 'paused' }, member.session))
      ).toMatchObject({
        revision: otherInitial.revision + 1,
        threadId,
        status: 'paused',
        runsForUserId: null,
      });
    });

    it('accepts only one concurrent edit or start at the same revision', async () => {
      // A-WRK-20
      const { workspaceId, member, administrator } = seed.team;
      const { automationId } = await scheduleWork(core, workspaceId, member, tomorrow());
      for (const change of [
        { prompt: 'Other words.' },
        { status: 'active', scheduledAt: tomorrow() },
      ]) {
        const { revision: expectedRevision } = await listed(core, automationId, member.session);
        const request = { automationId, expectedRevision };
        const replies = await Promise.all([
          core.call('automation.update', { ...request, prompt: 'Author edit.' }, member.session),
          core.call('automation.update', { ...request, ...change }, administrator.session),
        ]);
        expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(replies.find(({ status }) => status === 409)?.body.code).toBe('automation_conflict');
        expect(await listed(core, automationId, member.session)).toEqual(
          replies.find(({ status }) => status === 200)?.body
        );
      }
    });

    it('Case 7 & 8: preserves private Thread schedule behaviour for administrators and detects concurrent revision conflicts between author and administrator', async () => {
      // A-POL-54
      const { workspaceId, owner, member, administrator } = seed.team;

      // Case 7: private Thread stays as before (admin can read/pause/delete, cannot edit/start).
      const privThread = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Private place', visibility: 'private' },
          owner.session
        )
      ).id as string;
      const priv = await scheduleWork(core, workspaceId, owner, tomorrow(), privThread);
      const privListed = await listed(core, priv.automationId, administrator.session);
      expect(privListed).toMatchObject({ id: priv.automationId, threadId: privThread });
      const privPaused = ok(
        await core.call(
          'automation.update',
          {
            automationId: priv.automationId,
            expectedRevision: privListed.revision,
            status: 'paused',
          },
          administrator.session
        )
      );
      expect(
        (
          await core.call(
            'automation.update',
            {
              automationId: priv.automationId,
              expectedRevision: privPaused.revision,
              prompt: 'No.',
            },
            administrator.session
          )
        ).status
      ).toBe(403);
      expect(
        (
          await core.call(
            'automation.update',
            {
              automationId: priv.automationId,
              expectedRevision: privPaused.revision,
              status: 'active',
              scheduledAt: tomorrow(),
            },
            administrator.session
          )
        ).status
      ).toBe(403);

      // Case 8: author changes text while administrator starts an older revision -> conflict.
      const shared = await scheduleWork(core, workspaceId, member, tomorrow());
      const sharedListed = await listed(core, shared.automationId, member.session);
      const paused = ok(
        await core.call(
          'automation.update',
          {
            automationId: shared.automationId,
            expectedRevision: sharedListed.revision,
            status: 'paused',
          },
          member.session
        )
      );
      const authorWon = ok(
        await core.call(
          'automation.update',
          {
            automationId: shared.automationId,
            expectedRevision: paused.revision,
            prompt: 'Author won.',
          },
          member.session
        )
      );
      const staleAdminStart = await core.call(
        'automation.update',
        {
          automationId: shared.automationId,
          expectedRevision: paused.revision,
          status: 'active',
          scheduledAt: tomorrow(),
        },
        administrator.session
      );
      expect(staleAdminStart.status).toBe(409);
      expect((await listed(core, shared.automationId, member.session))?.revision).toBe(
        authorWon.revision
      );
    });
  });

  describe('with a non-member administrator', () => {
    let core: Core;
    beforeAll(async () => {
      core = await openServerOnly();
    });
    afterAll(async () => {
      await core?.stop();
    });

    it('Case 2: lets a Workspace owner who is not an administrator pause a member schedule, and refuses edit, delete, and start', async () => {
      // A-POL-75, ENG-ADMIN-TOKEN-MANAGE-1226
      const { workspaceId, owner, member } = seed.team;
      const { automationId } = await scheduleWork(core, workspaceId, member, tomorrow());
      const initial = await listed(core, automationId, owner.session);
      expect(initial.status).toBe('active');

      const paused = ok(
        await core.call(
          'automation.update',
          { automationId, expectedRevision: initial.revision, status: 'paused' },
          owner.session
        )
      );
      expect(paused.status).toBe('paused');
      expect(paused.runsForUserId).toBeNull();

      expect(
        (
          await core.call(
            'automation.update',
            { automationId, expectedRevision: paused.revision, prompt: 'Owner words.' },
            owner.session
          )
        ).status
      ).toBe(403);
      expect(
        (
          await core.call(
            'automation.update',
            {
              automationId,
              expectedRevision: paused.revision,
              status: 'active',
              scheduledAt: tomorrow(),
            },
            owner.session
          )
        ).status
      ).toBe(403);
      expect((await core.call('automation.delete', { automationId }, owner.session)).status).toBe(
        403
      );
      expect((await listed(core, automationId, owner.session))?.status).toBe('paused');
    });

    it('allows a nonmember administrator to pause and delete shared schedules only', async () => {
      // A-POL-54, A-POL-75
      const { workspaceId, member, administrator } = seed.team;
      const { id } = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Private work', visibility: 'private' },
          member.session
        )
      );
      const privateWork = await scheduleWork(core, workspaceId, member, tomorrow(), id);
      const sharedWork = await scheduleWork(core, workspaceId, member, tomorrow());
      const privateBefore = await listed(core, privateWork.automationId, member.session);
      const sharedBefore = await listed(core, sharedWork.automationId, administrator.session);
      const manage = async (automationId: string, expectedRevision: number) => {
        const pause = await core.call(
          'automation.update',
          { automationId, expectedRevision, status: 'paused' },
          administrator.session
        );
        const remove = await core.call(
          'automation.delete',
          { automationId },
          administrator.session
        );
        return [pause.status, remove.status];
      };
      expect(await manage(privateWork.automationId, privateBefore.revision)).toEqual([403, 403]);
      expect(await listed(core, privateWork.automationId, member.session)).toEqual(privateBefore);
      expect(await manage(sharedWork.automationId, sharedBefore.revision)).toEqual([200, 204]);
    });
  });

  it('Case 3 & 11: pauses an active schedule whenever a non-starter edits it, runs for the administrator after explicit start with ordinary rights, and keeps the author as author', async () => {
    // A-POL-79, A-POL-80, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openWorkers(seed, undefined, MOVABLE_CLOCK);
    await joinWorkspace(core, workspaceId, owner, administrator);
    let clockOffsetMs = 0;
    const inCoreTime = (ms: number) => new Date(Date.now() + clockOffsetMs + ms).toISOString();
    const { automationId, threadId } = await scheduleWork(
      core,
      workspaceId,
      member,
      inCoreTime(3000)
    );
    const initial = await listed(core, automationId, administrator.session);

    // Admin edits instruction of active schedule -> must pause (and combined edit+active must not bypass pause).
    const combined = await core.call(
      'automation.update',
      {
        automationId,
        expectedRevision: initial.revision,
        prompt: 'Should not activate in same step.',
        status: 'active',
        scheduledAt: inCoreTime(2000),
      },
      administrator.session
    );
    expect(combined.status).toBe(409);
    expect(combined.body).toMatchObject({
      code: 'automation_conflict',
      message: RUNNING_FOR_OTHER_TEXT,
    });

    const edited = ok(
      await core.call(
        'automation.update',
        { automationId, expectedRevision: initial.revision, prompt: 'Admin updated prompt.' },
        administrator.session
      )
    );
    expect(edited.status).toBe('paused');
    expect(edited.runsForUserId).toBeNull();
    expect(edited.nextScheduledAt).toBeNull();
    expect(edited.responsibleUserId).toBe(member.userId);

    // Advance the scheduler clock past the original due instant: nothing runs while paused.
    await core.passTime(5_000);
    clockOffsetMs += 5_000;
    expect(
      ok(await core.call('automation.history', { automationId }, administrator.session)).items
    ).toEqual([]);
    expect(host.turns).toEqual([]);

    // Admin explicitly starts the edited revision -> runs for admin, author stays member.
    const started = ok(
      await core.call(
        'automation.update',
        {
          automationId,
          expectedRevision: edited.revision,
          status: 'active',
          scheduledAt: inCoreTime(2000),
        },
        administrator.session
      )
    );
    expect(started.status).toBe('active');
    expect(started.responsibleUserId).toBe(member.userId);
    expect(started.runsForUserId).toBe(administrator.userId);

    await core.passTime(3_000);
    clockOffsetMs += 3_000;
    const task = await firstRun(core, workspaceId, administrator, { automationId, threadId });
    await endOfTask(core, host, task, administrator);
    const hist = ok(await core.call('automation.history', { automationId }, administrator.session));
    expect(hist.items[0]?.record.snapshot.actor.responsibleUserId).toBe(administrator.userId);
    expect(hist.items[0]?.record.snapshot.prompt).toBe('Admin updated prompt.');

    // Case 11: Author edits while administrator is the active starter -> must pause!
    const current = await listed(core, automationId, member.session);
    const authorCombined = await core.call(
      'automation.update',
      {
        automationId,
        expectedRevision: current.revision,
        prompt: 'Author bypass attempt.',
        status: 'active',
        scheduledAt: inCoreTime(86_400_000),
      },
      member.session
    );
    expect(authorCombined.status).toBe(409);
    expect(authorCombined.body).toMatchObject({
      code: 'automation_conflict',
      message: RUNNING_FOR_OTHER_TEXT,
    });

    const authorEdited = ok(
      await core.call(
        'automation.update',
        { automationId, expectedRevision: current.revision, prompt: 'Author updated prompt.' },
        member.session
      )
    );
    expect(authorEdited.status).toBe('paused');
    expect(authorEdited.runsForUserId).toBeNull();
    expect(authorEdited.responsibleUserId).toBe(member.userId);
  }, 180_000);

  it('Case 4: when the author leaves, no run starts, a non-member administrator can pause and delete but not start, and a member administrator can start it under their own rights', async () => {
    // A-POL-26, A-POL-80, A-POL-104
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    // Create a second administrator who IS a Workspace member, while `administrator` stays a non-member.
    const memberAdmin = await openSession(core, 'member-admin', 'sign-up');
    await joinWorkspace(core, workspaceId, owner, memberAdmin);
    const memberAdminToken = await issueToken(
      core,
      administrator,
      memberAdmin.userId,
      'server-admin'
    );

    const first = await scheduleWork(core, workspaceId, member, inTime(4000));
    const second = await scheduleWork(core, workspaceId, member, tomorrow());
    await removeMember(core, workspaceId, owner, member);

    // No run starts for the departed author.
    await expect
      .poll(
        async () =>
          ok(
            await core.call(
              'automation.history',
              { automationId: first.automationId },
              owner.session
            )
          ).items[0]?.record?.state,
        { timeout: 30_000 }
      )
      .toBe('admission-failed');
    expect(host.turns).toEqual([]);

    // Non-member administrator can pause and delete `second`, and CANNOT start it.
    const secondListed = await listed(core, second.automationId, administrator.session);
    const nonMemberPaused = ok(
      await core.call(
        'automation.update',
        {
          automationId: second.automationId,
          expectedRevision: secondListed.revision,
          status: 'paused',
        },
        administrator.session
      )
    );
    expect(nonMemberPaused.status).toBe('paused');
    const nonMemberStart = await core.call(
      'automation.update',
      {
        automationId: second.automationId,
        expectedRevision: nonMemberPaused.revision,
        status: 'active',
        scheduledAt: tomorrow(),
      },
      administrator.session
    );
    expect(nonMemberStart.status).toBe(403);
    expect(nonMemberStart.body).toMatchObject({
      code: 'forbidden',
      message: MEMBER_REQUIRED_TO_START_TEXT,
    });
    expect(
      (
        await core.call(
          'automation.delete',
          { automationId: second.automationId },
          administrator.session
        )
      ).status
    ).toBe(204);

    // Member administrator starts `first` -> next run succeeds under memberAdmin.
    const firstListed = await listed(core, first.automationId, memberAdminToken.caller);
    const firstPaused = ok(
      await core.call(
        'automation.update',
        {
          automationId: first.automationId,
          expectedRevision: firstListed.revision,
          status: 'paused',
        },
        memberAdminToken.caller
      )
    );
    ok(
      await core.call(
        'automation.update',
        {
          automationId: first.automationId,
          expectedRevision: firstPaused.revision,
          status: 'active',
          scheduledAt: inTime(2000),
        },
        memberAdminToken.caller
      )
    );
    const task = await firstRun(core, workspaceId, owner, first);
    await endOfTask(core, host, task, owner);
    const hist = ok(
      await core.call('automation.history', { automationId: first.automationId }, owner.session)
    );
    expect(hist.items[0]?.record.snapshot.actor.responsibleUserId).toBe(memberAdmin.userId);
  }, 180_000);

  it('Case 5: in a limited shared Thread unreadable to an administrator after its author leaves, hides text and Thread details while allowing pause, timing edit, and delete', async () => {
    // A-POL-30, A-POL-54, A-POL-75
    const { workspaceId, owner, member, administrator } = seed.team;
    const core = await openServerOnly();
    try {
      const secretThreadName = 'Boardroom-Limited-Secret-Title';
      const secretScheduleName = 'Boardroom-Secret-Schedule-Name';
      const secretPrompt = 'Boardroom-Secret-Prompt-Body';
      const threadId = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: secretThreadName, visibility: 'workspace' },
          member.session
        )
      ).id as string;
      const created = ok(
        await core.call(
          'automation.create',
          {
            workspaceId,
            threadId,
            name: secretScheduleName,
            prompt: secretPrompt,
            intervalSeconds: 3600,
          },
          member.session
        )
      );
      ok(
        await core.call(
          'automation.update',
          {
            automationId: created.id,
            expectedRevision: created.revision,
            status: 'active',
            scheduledAt: tomorrow(),
          },
          member.session
        )
      );
      await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });
      await removeMember(core, workspaceId, owner, member);

      const listReply = await core.call('automation.list', {}, administrator.session);
      const found = ok(listReply).items.find(({ id }: { id: string }) => id === created.id);
      expect(found).toBeDefined();
      expect(found).toMatchObject({
        id: created.id,
        workspaceId,
        responsibleUserId: member.userId,
        runsForUserId: member.userId,
        status: 'active',
        intervalSeconds: 3600,
        detailsHidden: true,
      });
      expect(typeof found.revision).toBe('number');
      expect(found.name).toBeUndefined();
      expect(found.prompt).toBeUndefined();
      expect(found.threadId).toBeUndefined();
      for (const secret of [secretThreadName, secretScheduleName, secretPrompt]) {
        expect(listReply.raw).not.toContain(secret);
      }

      // History, instruction edit, target Thread change, and start are refused without leaking secrets.
      const otherThreadId = ok(
        await core.call(
          'thread.create',
          { workspaceId, name: 'Public', visibility: 'workspace' },
          owner.session
        )
      ).id as string;
      const histReply = await core.call(
        'automation.history',
        { automationId: created.id },
        administrator.session
      );
      expect(histReply.status).toBe(403);
      const editPromptReply = await core.call(
        'automation.update',
        { automationId: created.id, expectedRevision: found.revision, prompt: 'New text.' },
        administrator.session
      );
      expect(editPromptReply.status).toBe(403);
      expect(editPromptReply.body).toMatchObject({
        code: 'forbidden',
        message: LIMITED_THREAD_TEXT,
      });
      const retargetReply = await core.call(
        'automation.update',
        { automationId: created.id, expectedRevision: found.revision, threadId: otherThreadId },
        administrator.session
      );
      expect(retargetReply.status).toBe(403);
      expect(retargetReply.body).toMatchObject({
        code: 'forbidden',
        message: LIMITED_THREAD_TEXT,
      });

      // Pause works and returns the redacted shape.
      const pauseReply = await core.call(
        'automation.update',
        { automationId: created.id, expectedRevision: found.revision, status: 'paused' },
        administrator.session
      );
      const paused = ok(pauseReply);
      expect(paused).toMatchObject({
        id: created.id,
        status: 'paused',
        runsForUserId: null,
        detailsHidden: true,
      });
      expect(paused.name).toBeUndefined();
      expect(paused.prompt).toBeUndefined();

      // Start is refused on unreadable limited Thread.
      const startReply = await core.call(
        'automation.update',
        {
          automationId: created.id,
          expectedRevision: paused.revision,
          status: 'active',
          scheduledAt: tomorrow(),
        },
        administrator.session
      );
      expect(startReply.status).toBe(403);
      expect(startReply.body).toMatchObject({
        code: 'forbidden',
        message: LIMITED_THREAD_TEXT,
      });

      // Timing edit works using revision from the list/update answer.
      const timingReply = await core.call(
        'automation.update',
        { automationId: created.id, expectedRevision: paused.revision, intervalSeconds: 7200 },
        administrator.session
      );
      const timed = ok(timingReply);
      expect(timed).toMatchObject({ id: created.id, intervalSeconds: 7200, detailsHidden: true });

      // Delete works.
      expect(
        (await core.call('automation.delete', { automationId: created.id }, administrator.session))
          .status
      ).toBe(204);

      // No answer, error, or Audit event leaks the Thread or schedule texts.
      const events = await listAuditActions(core, workspaceId, administrator.session);
      const combined = [
        listReply.raw,
        histReply.raw,
        editPromptReply.raw,
        retargetReply.raw,
        pauseReply.raw,
        startReply.raw,
        timingReply.raw,
        JSON.stringify(events),
      ].join('\n');
      for (const secret of [secretThreadName, secretScheduleName, secretPrompt]) {
        expect(combined).not.toContain(secret);
      }
    } finally {
      await core.stop();
    }
  });

  it('distinguishes starting the saved revision from changing it in the same request', async () => {
    // A-WRK-20, A-POL-80
    const { workspaceId, owner, member, administrator } = seed.team;
    const core = await openServerOnly();
    try {
      await joinWorkspace(core, workspaceId, owner, administrator);
      const { automationId } = await scheduleWork(core, workspaceId, member, tomorrow());
      const change = (who: Person, expectedRevision: number, fields: object) =>
        core.call('automation.update', { automationId, expectedRevision, ...fields }, who.session);
      const start = { status: 'active', scheduledAt: tomorrow() };
      const initial = await listed(core, automationId, administrator.session);
      const rev1 = ok(await change(administrator, initial.revision, start));
      expect(rev1).toMatchObject({
        revision: initial.revision + 1,
        runsForUserId: administrator.userId,
      });
      const rev2 = ok(
        await change(administrator, rev1.revision, { ...start, intervalSeconds: 300 })
      );
      expect(rev2).toMatchObject({
        revision: rev1.revision + 1,
        status: 'active',
        intervalSeconds: 300,
      });
      const paused = ok(await change(owner, rev2.revision, { status: 'paused' }));
      const combined = { ...start, prompt: 'New work.' };
      const refused = await change(administrator, paused.revision, combined);
      expect(refused).toMatchObject({ status: 409, body: { code: 'automation_conflict' } });
      expect(refused.body.message).not.toBe(RUNNING_FOR_OTHER_TEXT);
      const memberUpdated = ok(await change(member, paused.revision, combined));
      expect(memberUpdated).toMatchObject({
        revision: paused.revision + 1,
        status: 'active',
        runsForUserId: member.userId,
      });
      await removeMember(core, workspaceId, owner, member);
      const adminStarted = ok(await change(administrator, memberUpdated.revision, start));
      expect(adminStarted).toMatchObject({
        revision: memberUpdated.revision + 1,
        runsForUserId: administrator.userId,
        responsibleUserId: member.userId,
      });
    } finally {
      await core.stop();
    }
  });

  it('Case 10: an administrator who started a schedule and then loses administrator status keeps ordinary rights on the next run and loses edit/delete rights while the author keeps them', async () => {
    // A-POL-74, A-POL-75, A-POL-79, A-POL-80
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    const secondAdmin = await openSession(core, 'temp-admin', 'sign-up');
    await joinWorkspace(core, workspaceId, owner, secondAdmin);
    const adminToken = await issueToken(core, administrator, secondAdmin.userId, 'server-admin');

    const { automationId, threadId } = await scheduleWork(core, workspaceId, member, tomorrow());
    const initial = await listed(core, automationId, adminToken.caller);
    const paused = ok(
      await core.call(
        'automation.update',
        { automationId, expectedRevision: initial.revision, status: 'paused' },
        adminToken.caller
      )
    );
    ok(
      await core.call(
        'automation.update',
        {
          automationId,
          expectedRevision: paused.revision,
          status: 'active',
          scheduledAt: inTime(3000),
        },
        adminToken.caller
      )
    );
    // Revoke secondAdmin's server-admin Token while secondAdmin stays an ordinary member.
    await revokeToken(core, administrator.session, adminToken.tokenId);

    // Next run still executes under secondAdmin's ordinary Workspace membership.
    const task = await firstRun(core, workspaceId, owner, { automationId, threadId });
    await endOfTask(core, host, task, owner);
    const hist = ok(await core.call('automation.history', { automationId }, owner.session));
    expect(hist.items[0]?.record.snapshot.actor.responsibleUserId).toBe(secondAdmin.userId);

    // secondAdmin can no longer edit or delete the schedule, while the original author still can.
    const current = await listed(core, automationId, secondAdmin.session);
    expect(
      (
        await core.call(
          'automation.update',
          { automationId, expectedRevision: current.revision, prompt: 'No longer admin.' },
          secondAdmin.session
        )
      ).status
    ).toBe(403);
    expect(
      (await core.call('automation.delete', { automationId }, secondAdmin.session)).status
    ).toBe(403);
    expect((await core.call('automation.delete', { automationId }, member.session)).status).toBe(
      204
    );
  }, 180_000);

  it('Case 9: survives A -> administrator B -> A starter changes across backup, restore (paused), and export', async () => {
    // A-STO-22, A-WRK-19, A-WRK-20
    const { workspaceId, owner, member, administrator } = seed.team;
    const { core: first, host } = await openWorkers(seed);
    let core = first;
    await joinWorkspace(core, workspaceId, owner, administrator);
    const { automationId, threadId } = await scheduleWork(core, workspaceId, member, tomorrow());
    const change = async (caller: Caller, expectedRevision: number, fields: object) =>
      ok(
        await core.call('automation.update', { automationId, expectedRevision, ...fields }, caller)
      );
    const records = async () =>
      ok(await core.call('automation.history', { automationId }, owner.session)).items;
    // One interval passes while Core is stopped. Its first instant expires and the second is due on restart.
    const intervalSeconds = 660;
    const pause = { status: 'paused' };
    const initial = await listed(core, automationId, member.session);
    let current = await change(member.session, initial.revision, { ...pause, intervalSeconds });
    let elapsed = 0;
    const people = [member, administrator, member];
    for (const person of people) {
      if (current.status === 'active')
        current = await change(owner.session, current.revision, pause);
      current = await change(person.session, current.revision, {
        status: 'active',
        scheduledAt: inTime(elapsed + 3000),
      });
      await host.disconnect();
      await core.stop();
      elapsed += intervalSeconds * 1000;
      core = await startCore({
        dataRoot: core.dataRoot,
        mode: 'server',
        identified: true,
        daysLater: elapsed / 86_400_000,
      });
      await host.connect();
      const turnId = await eventually('the next scheduled Turn', async () => {
        const latest = (await records())[0]?.record;
        return latest?.definitionRevision === current.revision &&
          latest.state === 'admission-accepted'
          ? latest.turnId
          : undefined;
      });
      const turn = await endOfTask(core, host, { workspaceId, threadId, turnId }, owner);
      expect(turn.triggerActor.responsibleUserId).toBe(person.userId);
    }
    const expected = people.flatMap(({ userId }) =>
      ['occurrence', 'expired-range'].map((kind) => ({
        kind,
        record: { snapshot: { actor: { responsibleUserId: userId } } },
      }))
    );
    expect(await records()).toMatchObject(expected);

    // Export succeeds and its archive contains the occurrence starter actors.
    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    expect(exported.exportId).toBeTruthy();
    const archiveFiles = await readExport(
      core,
      workspaceId,
      exported.exportId,
      administrator.session
    );
    const occurrencesText = archiveFiles.get('records/recurring-occurrences.jsonl') ?? '';
    expect(occurrencesText.length).toBeGreaterThan(0);
    const exportedActors: string[] = [];
    for (const line of occurrencesText.split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as {
        scheduleId?: string;
        snapshot?: { actor?: { responsibleUserId?: string } };
      };
      if (row.scheduleId !== automationId) continue;
      const actorId = row.snapshot?.actor?.responsibleUserId;
      if (typeof actorId === 'string') exportedActors.push(actorId);
    }
    expect(exportedActors).toContain(member.userId);
    expect(exportedActors).toContain(administrator.userId);

    const backupId = allocateEntityId('wsbak');
    expect(
      ok(
        await core.call(
          'workspace.backup-capture',
          { workspaceId, backupId, purpose: 'backup' },
          administrator.session
        )
      ).disposition
    ).toBe('sealed');
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    expect(
      ok(
        await core.call(
          'workspace.backup-restore',
          await reviewedRestore(core, workspaceId, backupId, administrator.session),
          administrator.session
        )
      ).disposition
    ).toBe('restored');

    const restored = await listed(core, automationId, member.session);
    expect(restored).toMatchObject({
      id: automationId,
      responsibleUserId: member.userId,
      runsForUserId: null,
      status: 'paused',
    });
    const history = ok(await core.call('automation.history', { automationId }, member.session));
    expect(history.items).toMatchObject(expected);
    const starters = history.items
      .filter((item: { kind: string }) => item.kind === 'occurrence')
      .map(
        (item: { record: { snapshot: { actor: { responsibleUserId: string } } } }) =>
          item.record.snapshot.actor.responsibleUserId
      );
    expect(starters).toContain(member.userId);
    expect(starters).toContain(administrator.userId);
  }, 240_000);
});
