import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import { OperationError } from './operation-error.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { createKeyedMembershipFixture } from './test-support/fix-web-p2-keyed-membership-fixture.js';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type CapturedOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: string | null;
      readonly status: number | null;
      readonly message: string;
      readonly error: unknown;
    };

async function captureOutcome<T>(promise: Promise<T>): Promise<CapturedOutcome<T>> {
  return await promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({
      ok: false as const,
      code: error instanceof OperationError ? error.code : null,
      status: error instanceof OperationError ? error.status : null,
      message: error instanceof Error ? error.message : String(error),
      error,
    })
  );
}

function expectOperationSuccess<T>(outcome: CapturedOutcome<T>): T {
  expect({
    ok: outcome.ok,
    error: outcome.ok
      ? null
      : { code: outcome.code, status: outcome.status, message: outcome.message },
  }).toEqual({ ok: true, error: null });
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function expectWorkspaceAccessDenied(outcome: CapturedOutcome<unknown>): void {
  expect({
    ok: outcome.ok,
    status: outcome.ok ? null : outcome.status,
    code: outcome.ok ? null : outcome.code,
  }).toEqual({
    ok: false,
    status: 403,
    code: 'workspace_access_denied',
  });
}

/**
 * Deterministically pauses the first keyed `workspace.membership.query` for `targetWorkspaceId`
 * right after the Storage Worker returns snapshots and before `runWithWorkspaceMembershipContext`
 * installs them, runs `concurrentMutation`, then releases the paused load.
 */
async function invokeDuringMidLoadWorkspaceQuery<T>(
  targetWorkspaceId: string,
  read: () => Promise<T>,
  concurrentMutation: () => Promise<void>
): Promise<CapturedOutcome<T>> {
  expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

  const client = getControlStoreWorkerClient();
  const originalReadCore = client.readCoreSnapshotAtRoot.bind(client);
  const loadedSnapshot = deferred();
  const proceed = deferred();
  let pausedOnce = false;

  const spy = vi.spyOn(client, 'readCoreSnapshotAtRoot').mockImplementation((async (
    dataRoot: string,
    queryName: Parameters<typeof client.readCoreSnapshotAtRoot>[1],
    params: Parameters<typeof client.readCoreSnapshotAtRoot>[2],
    timeoutMs?: number
  ) => {
    const reply = await originalReadCore(dataRoot, queryName, params, timeoutMs);
    if (
      !pausedOnce &&
      queryName === 'core.workspace-authority-read' &&
      (params as { mode?: string; targetWorkspaceId?: string }).mode === 'workspace' &&
      (params as { mode?: string; targetWorkspaceId?: string }).targetWorkspaceId ===
        targetWorkspaceId
    ) {
      pausedOnce = true;
      loadedSnapshot.resolve();
      await proceed.promise;
    }
    return reply;
  }) as typeof client.readCoreSnapshotAtRoot);

  const readPromise = read();
  try {
    await loadedSnapshot.promise;
    await concurrentMutation();
  } finally {
    proceed.resolve();
  }

  try {
    return await captureOutcome(readPromise);
  } finally {
    spy.mockRestore();
  }
}

/**
 * Runs `concurrentMutation` once during `recheckEntry` — after `runWithWorkspaceMembershipContext`
 * has installed the caller's keyed snapshot for another Workspace and before `admitOperation`
 * consumes it — proving a membership change for W never clears an in-flight read's snapshot for P.
 */
async function invokeDuringPostLoadRecheck<T>(
  readWithRecheck: (recheckEntry: () => Promise<void>) => Promise<T>,
  concurrentMutation: () => Promise<void>
): Promise<CapturedOutcome<T>> {
  expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
  let ranOnce = false;
  return await captureOutcome(
    readWithRecheck(async () => {
      if (ranOnce) return;
      ranOnce = true;
      await concurrentMutation();
    })
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
});

it.each(['current', 'expired'])(
  'A-POL-23 and A-POL-27 decide preview when the final offer read returns with session status %s',
  async (state) => {
    const expires = Date.now() + 60 * 60 * 1000;
    const fixture = await createKeyedMembershipFixture(new Date(expires));
    try {
      const workspace = await fixture.createSharedWorkspace('Field studies');
      const { inviteLink, invitation } = await fixture.invoke(
        'workspace.invitation-create',
        {
          workspaceId: workspace.id,
          requestId: randomUUID(),
          delivery: 'link',
          inviteeEmail: fixture.callerEmail,
          expiresAt: new Date(expires + 60 * 60 * 1000).toISOString(),
        },
        { kind: 'public', actor: fixture.ownerActor }
      );
      const code = inviteLink!.split('=')[1]!;
      const outcome = await invokeDuringMidLoadWorkspaceQuery(
        workspace.id,
        () =>
          fixture.invoke(
            'workspace.invitation-preview',
            { code },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          // The offer stays pending on both sides of the session's exact expiry.
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(state === 'expired' ? expires : expires - 1);
        }
      );
      if (state === 'expired') {
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.status).toBe(401);
        expect(outcome.code).toBe('core.auth.unauthenticated');
        expect(JSON.stringify(outcome.error)).not.toMatch(
          /workspaceName|inviterName|membershipStatus|addressedInvitation/
        );
      } else {
        expect(expectOperationSuccess(outcome)).toMatchObject({
          workspaceName: workspace.name,
          membershipStatus: null,
          addressedInvitation: {
            invitationId: invitation.invitationId,
            revision: invitation.revision,
          },
        });
      }
    } finally {
      vi.useRealTimers();
      await fixture.dispose();
    }
  }
);

// Owner: docs/core/policy.md (current user authority per effect), plan row fix-web-p2-1216.
describe('FIX-WEB-P2 witness 3 (keyed reads during concurrent membership changes)', () => {
  it('(a1) keeps attention.list for personal Workspace P succeeding during mid-load invitation accept for W', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedMidLoad = await fixture.createSharedWorkspace('Shared Accept Mid-Load');
      const midLoadInvitation = await fixture.inviteUser(sharedMidLoad.id, fixture.callerEmail);

      const midLoadOutcome = await invokeDuringMidLoadWorkspaceQuery(
        fixture.personalWorkspace.id,
        () =>
          fixture.invoke(
            'attention.list',
            { workspaceId: fixture.personalWorkspace.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const accepted = await fixture.invoke(
            'workspace.my-invitation-accept',
            {
              invitationId: midLoadInvitation.invitationId,
              expectedRevision: midLoadInvitation.revision,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.callerActor }
          );
          expect(accepted.invitation.effectiveStatus).toBe('accepted');
        }
      );
      expect(expectOperationSuccess(midLoadOutcome)).toEqual({ items: [] });
    } finally {
      await fixture.dispose();
    }
  });

  it('(a2) keeps loaded attention.list snapshot for personal Workspace P intact during post-load invitation accept for W', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedPostLoad = await fixture.createSharedWorkspace('Shared Accept Post-Load');
      const postLoadInvitation = await fixture.inviteUser(sharedPostLoad.id, fixture.callerEmail);

      const postLoadOutcome = await invokeDuringPostLoadRecheck(
        (recheckEntry) =>
          fixture.invoke(
            'attention.list',
            { workspaceId: fixture.personalWorkspace.id },
            { kind: 'public', actor: fixture.callerActor, recheckEntry }
          ),
        async () => {
          const accepted = await fixture.invoke(
            'workspace.my-invitation-accept',
            {
              invitationId: postLoadInvitation.invitationId,
              expectedRevision: postLoadInvitation.revision,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.callerActor }
          );
          expect(accepted.invitation.effectiveStatus).toBe('accepted');
        }
      );
      expect(expectOperationSuccess(postLoadOutcome)).toEqual({ items: [] });
    } finally {
      await fixture.dispose();
    }
  });

  it('(b1) keeps attention.list for personal Workspace P succeeding during mid-load invitation decline for W', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedMidLoad = await fixture.createSharedWorkspace('Shared Decline Mid-Load');
      const midLoadInvitation = await fixture.inviteUser(sharedMidLoad.id, fixture.callerEmail);

      const midLoadOutcome = await invokeDuringMidLoadWorkspaceQuery(
        fixture.personalWorkspace.id,
        () =>
          fixture.invoke(
            'attention.list',
            { workspaceId: fixture.personalWorkspace.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const declined = await fixture.invoke(
            'workspace.my-invitation-decline',
            {
              invitationId: midLoadInvitation.invitationId,
              expectedRevision: midLoadInvitation.revision,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.callerActor }
          );
          expect(declined.invitation.effectiveStatus).toBe('declined');
        }
      );
      expect(expectOperationSuccess(midLoadOutcome)).toEqual({ items: [] });
    } finally {
      await fixture.dispose();
    }
  });

  it('(b2) keeps loaded attention.list snapshot for personal Workspace P intact during post-load invitation decline for W', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedPostLoad = await fixture.createSharedWorkspace('Shared Decline Post-Load');
      const postLoadInvitation = await fixture.inviteUser(sharedPostLoad.id, fixture.callerEmail);

      const postLoadOutcome = await invokeDuringPostLoadRecheck(
        (recheckEntry) =>
          fixture.invoke(
            'attention.list',
            { workspaceId: fixture.personalWorkspace.id },
            { kind: 'public', actor: fixture.callerActor, recheckEntry }
          ),
        async () => {
          const declined = await fixture.invoke(
            'workspace.my-invitation-decline',
            {
              invitationId: postLoadInvitation.invitationId,
              expectedRevision: postLoadInvitation.revision,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.callerActor }
          );
          expect(declined.invitation.effectiveStatus).toBe('declined');
        }
      );
      expect(expectOperationSuccess(postLoadOutcome)).toEqual({ items: [] });
    } finally {
      await fixture.dispose();
    }
  });

  it('(c1) keeps W member-list succeeding for a remaining member when another member is removed from W', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedForMembers = await fixture.createSharedWorkspace('Shared Member List');
      await fixture.acceptInvitation(
        fixture.callerActor,
        await fixture.inviteUser(sharedForMembers.id, fixture.callerEmail)
      );
      await fixture.acceptInvitation(
        fixture.otherMemberActor,
        await fixture.inviteUser(sharedForMembers.id, fixture.otherMemberEmail)
      );

      const memberListOutcome = await invokeDuringMidLoadWorkspaceQuery(
        sharedForMembers.id,
        () =>
          fixture.invoke(
            'workspace.member-list',
            { workspaceId: sharedForMembers.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const removed = await fixture.invoke(
            'workspace.member-remove',
            {
              workspaceId: sharedForMembers.id,
              targetUserId: fixture.otherMemberUserId,
              expectedRevision: 1,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.ownerActor }
          );
          expect(removed.member.status).toBe('removed');
        }
      );
      const memberList = expectOperationSuccess(memberListOutcome);
      expect(
        memberList.items.map((member) => ({ userId: member.userId, status: member.status }))
      ).toEqual(
        expect.arrayContaining([
          { userId: fixture.ownerUserId, status: 'active' },
          { userId: fixture.callerUserId, status: 'active' },
          { userId: fixture.otherMemberUserId, status: 'removed' },
        ])
      );
    } finally {
      await fixture.dispose();
    }
  });

  it('(c2) keeps W invitation-list succeeding for a remaining member when another member is removed from W', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedForInvitations = await fixture.createSharedWorkspace('Shared Invitation List');
      await fixture.acceptInvitation(
        fixture.callerActor,
        await fixture.inviteUser(sharedForInvitations.id, fixture.callerEmail)
      );
      await fixture.acceptInvitation(
        fixture.otherMemberActor,
        await fixture.inviteUser(sharedForInvitations.id, fixture.otherMemberEmail)
      );
      const pendingOutsider = await fixture.inviteUser(
        sharedForInvitations.id,
        fixture.outsiderEmail
      );

      const invitationListOutcome = await invokeDuringMidLoadWorkspaceQuery(
        sharedForInvitations.id,
        () =>
          fixture.invoke(
            'workspace.invitation-list',
            { workspaceId: sharedForInvitations.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const removed = await fixture.invoke(
            'workspace.member-remove',
            {
              workspaceId: sharedForInvitations.id,
              targetUserId: fixture.otherMemberUserId,
              expectedRevision: 1,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.ownerActor }
          );
          expect(removed.member.status).toBe('removed');
        }
      );
      const invitationList = expectOperationSuccess(invitationListOutcome);
      expect(
        invitationList.items.find(
          (invitation) => invitation.invitationId === pendingOutsider.invitationId
        )
      ).toMatchObject({
        invitationId: pendingOutsider.invitationId,
        workspaceId: sharedForInvitations.id,
        inviteeUserId: fixture.outsiderUserId,
        effectiveStatus: 'pending',
      });
    } finally {
      await fixture.dispose();
    }
  });

  it('(d) control: refuses in-flight and follow-up reads of W when the caller is removed from W while personal Workspace P succeeds', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedForPersonalCheck = await fixture.createSharedWorkspace('Shared Control Personal');
      await fixture.acceptInvitation(
        fixture.callerActor,
        await fixture.inviteUser(sharedForPersonalCheck.id, fixture.callerEmail)
      );

      const personalOutcome = await invokeDuringMidLoadWorkspaceQuery(
        fixture.personalWorkspace.id,
        () =>
          fixture.invoke(
            'attention.list',
            { workspaceId: fixture.personalWorkspace.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const removed = await fixture.invoke(
            'workspace.member-remove',
            {
              workspaceId: sharedForPersonalCheck.id,
              targetUserId: fixture.callerUserId,
              expectedRevision: 1,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.ownerActor }
          );
          expect(removed.member.status).toBe('removed');
        }
      );
      expect(expectOperationSuccess(personalOutcome)).toEqual({ items: [] });

      const removedWorkspaceAttention = await captureOutcome(
        fixture.invoke(
          'attention.list',
          { workspaceId: sharedForPersonalCheck.id },
          { kind: 'public', actor: fixture.callerActor }
        )
      );
      expectWorkspaceAccessDenied(removedWorkspaceAttention);

      const sharedForMemberList = await fixture.createSharedWorkspace('Shared Control Member List');
      await fixture.acceptInvitation(
        fixture.callerActor,
        await fixture.inviteUser(sharedForMemberList.id, fixture.callerEmail)
      );

      const refusedMemberList = await invokeDuringMidLoadWorkspaceQuery(
        sharedForMemberList.id,
        () =>
          fixture.invoke(
            'workspace.member-list',
            { workspaceId: sharedForMemberList.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const removed = await fixture.invoke(
            'workspace.member-remove',
            {
              workspaceId: sharedForMemberList.id,
              targetUserId: fixture.callerUserId,
              expectedRevision: 1,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.ownerActor }
          );
          expect(removed.member.status).toBe('removed');
        }
      );
      expectWorkspaceAccessDenied(refusedMemberList);

      const sharedForInvitationList = await fixture.createSharedWorkspace(
        'Shared Control Invitation List'
      );
      await fixture.acceptInvitation(
        fixture.callerActor,
        await fixture.inviteUser(sharedForInvitationList.id, fixture.callerEmail)
      );

      const refusedInvitationList = await invokeDuringMidLoadWorkspaceQuery(
        sharedForInvitationList.id,
        () =>
          fixture.invoke(
            'workspace.invitation-list',
            { workspaceId: sharedForInvitationList.id },
            { kind: 'public', actor: fixture.callerActor }
          ),
        async () => {
          const removed = await fixture.invoke(
            'workspace.member-remove',
            {
              workspaceId: sharedForInvitationList.id,
              targetUserId: fixture.callerUserId,
              expectedRevision: 1,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: fixture.ownerActor }
          );
          expect(removed.member.status).toBe('removed');
        }
      );
      expectWorkspaceAccessDenied(refusedInvitationList);
    } finally {
      await fixture.dispose();
    }
  });

  it('(e) refuses attention.list for W when the caller is removed from W during readNanoHostSnapshot while personal Workspace P succeeds', async () => {
    const fixture = await createKeyedMembershipFixture();
    try {
      const sharedWorkspace = await fixture.createSharedWorkspace('Shared Attention Await Removal');
      await fixture.acceptInvitation(
        fixture.callerActor,
        await fixture.inviteUser(sharedWorkspace.id, fixture.callerEmail)
      );

      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
      const client = getControlStoreWorkerClient();
      const originalReadNanoHostSnapshot = client.readNanoHostSnapshot.bind(client);
      const pausedSnapshot = deferred();
      const proceed = deferred();
      let pausedOnce = false;

      const spy = vi
        .spyOn(client, 'readNanoHostSnapshot')
        .mockImplementation(async (dataRoot, query, args) => {
          const snapshot = await originalReadNanoHostSnapshot(dataRoot, query, args);
          if (
            !pausedOnce &&
            query === 'nanohost.rejected-evidence' &&
            Array.isArray(args) &&
            args[0] === sharedWorkspace.id
          ) {
            pausedOnce = true;
            pausedSnapshot.resolve();
            await proceed.promise;
          }
          return snapshot;
        });

      const sharedAttentionPromise = fixture.invoke(
        'attention.list',
        { workspaceId: sharedWorkspace.id },
        { kind: 'public', actor: fixture.callerActor }
      );
      let personalOutcome: CapturedOutcome<{ items: unknown[] }>;
      try {
        await pausedSnapshot.promise;

        const removed = await fixture.invoke(
          'workspace.member-remove',
          {
            workspaceId: sharedWorkspace.id,
            targetUserId: fixture.callerUserId,
            expectedRevision: 1,
            requestId: randomUUID(),
          },
          { kind: 'public', actor: fixture.ownerActor }
        );
        expect(removed.member.status).toBe('removed');

        personalOutcome = await captureOutcome(
          fixture.invoke(
            'attention.list',
            { workspaceId: fixture.personalWorkspace.id },
            { kind: 'public', actor: fixture.callerActor }
          )
        );
      } finally {
        proceed.resolve();
      }

      try {
        expect(expectOperationSuccess(personalOutcome)).toEqual({ items: [] });
        const sharedAttentionOutcome = await captureOutcome(sharedAttentionPromise);
        expectWorkspaceAccessDenied(sharedAttentionOutcome);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await fixture.dispose();
    }
  });
});
