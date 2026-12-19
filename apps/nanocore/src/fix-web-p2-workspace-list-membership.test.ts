import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBetterAuth } from './auth/better-auth.js';
import type { Actor } from './auth/identity.js';
import { OperationError } from './operation-error.js';
import { createOperationEngine } from './operation-invocation.js';
import * as retrievalKnowledge from './retrieval-knowledge-adapter.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { admitPlacementTestMember } from './test-support/workspace-membership-location.js';
import { createWorkspaceOperationImplementations } from './workspace-operation-implementations.js';
import { createWorkspaceSharingOperationImplementations } from './workspace-sharing-operations.js';

interface MembershipListFixture {
  readonly dataRoot: string;
  readonly coreDb: ReturnType<typeof createTestCoreDb>;
  readonly ownerActor: Actor;
  readonly memberActor: Actor;
  readonly outsiderActor: Actor;
  readonly memberUserId: string;
  readonly personalWorkspace: { readonly id: string; readonly name: string };
  readonly sharedWorkspace: { readonly id: string; readonly name: string };
  readonly invoke: ReturnType<
    typeof createOperationEngine<
      Pick<
        ReturnType<typeof createWorkspaceOperationImplementations> &
          ReturnType<typeof createWorkspaceSharingOperationImplementations>,
        'workspace.list' | 'workspace.member-remove'
      >
    >
  >;
  dispose(): Promise<void>;
}

async function createFixture(): Promise<MembershipListFixture> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fix-web-p2-workspace-list-'));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  const auth = createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: {},
  });
  const authContext = await auth.$context;

  const memberSignup = await auth.api.signUpEmail({
    body: {
      email: `member-${randomUUID()}@example.invalid`,
      password: 'Password123!',
      name: 'Workspace Member',
    },
  });
  const outsiderSignup = await auth.api.signUpEmail({
    body: {
      email: `outsider-${randomUUID()}@example.invalid`,
      password: 'Password123!',
      name: 'Workspace Outsider',
    },
  });
  const memberUserId = memberSignup.user.id;
  const outsiderUserId = outsiderSignup.user.id;

  const ownerSession = await authContext.internalAdapter.createSession(ownerUserId);
  const memberSession = await authContext.internalAdapter.createSession(memberUserId);
  const outsiderSession = await authContext.internalAdapter.createSession(outsiderUserId);

  const personalWorkspace = await store.createWorkspace('Member Personal Workspace');
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: personalWorkspace.id,
    ownerUserId: memberUserId,
  });

  const sharedWorkspace = await store.createWorkspace('Owner Shared Workspace');
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: sharedWorkspace.id,
    ownerUserId,
  });
  admitPlacementTestMember(coreDb, sharedWorkspace.id, memberUserId, new Date());

  const inflightCommands = new WeakMap();
  const workspaceOps = createWorkspaceOperationImplementations({
    coreDb,
    store,
    inflightCommands,
  });
  const sharingOps = createWorkspaceSharingOperationImplementations({
    coreDb,
    store,
    inflightCommands,
  });
  const invoke = createOperationEngine(
    {
      'workspace.list': workspaceOps['workspace.list'],
      'workspace.member-remove': sharingOps['workspace.member-remove'],
    },
    { coreDb, store, dataRoot }
  );

  return {
    dataRoot,
    coreDb,
    ownerActor: { kind: 'session', userId: ownerUserId, sessionId: ownerSession!.id },
    memberActor: { kind: 'session', userId: memberUserId, sessionId: memberSession!.id },
    outsiderActor: { kind: 'session', userId: outsiderUserId, sessionId: outsiderSession!.id },
    memberUserId,
    personalWorkspace,
    sharedWorkspace,
    invoke,
    dispose: () => disposeTestStore(dataRoot, coreDb),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FIX-WEB-P2 witness (workspace.list concurrent membership removal)', () => {
  it('omits a Workspace removed between admission and notebook read without failing the list with 403', async () => {
    const fixture = await createFixture();
    try {
      const original = retrievalKnowledge.prepareAuthorizedWorkspaceNotebookRead;
      const preparedAll = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      let completedReads = 0;

      vi.spyOn(retrievalKnowledge, 'prepareAuthorizedWorkspaceNotebookRead').mockImplementation(
        async (target) => {
          const prepared = await original(target);
          completedReads += 1;
          if (completedReads === 2) {
            preparedAll.resolve();
            await proceed.promise;
          }
          return prepared;
        }
      );

      const listPromise = fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.memberActor }
      );
      try {
        await preparedAll.promise;

        const removed = await fixture.invoke(
          'workspace.member-remove',
          {
            workspaceId: fixture.sharedWorkspace.id,
            targetUserId: fixture.memberUserId,
            expectedRevision: 1,
            requestId: randomUUID(),
          },
          { kind: 'public', actor: fixture.ownerActor }
        );
        expect(removed.member.status).toBe('removed');
      } finally {
        proceed.resolve();
      }

      const outcome = await listPromise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({
          ok: false as const,
          code: error instanceof OperationError ? error.code : null,
          status: error instanceof OperationError ? error.status : null,
          message: error instanceof Error ? error.message : String(error),
          error,
        })
      );
      expect({
        ok: outcome.ok,
        error: outcome.ok
          ? null
          : { code: outcome.code, status: outcome.status, message: outcome.message },
      }).toEqual({ ok: true, error: null });
      if (!outcome.ok) throw outcome.error;

      expect(outcome.value.items.map((item) => item.workspace.id)).toEqual([
        fixture.personalWorkspace.id,
      ]);
      const serialized = JSON.stringify(outcome.value);
      expect(serialized).not.toContain(fixture.sharedWorkspace.id);
      expect(serialized).not.toContain(fixture.sharedWorkspace.name);
    } finally {
      await fixture.dispose();
    }
  });

  it('control: returns all currently authorized Workspaces when membership does not change', async () => {
    const fixture = await createFixture();
    try {
      const listed = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.memberActor }
      );
      expect(listed.items.map((item) => item.workspace.id).sort()).toEqual(
        [fixture.personalWorkspace.id, fixture.sharedWorkspace.id].sort()
      );
      expect(listed.items.map((item) => item.workspace.name).sort()).toEqual(
        [fixture.personalWorkspace.name, fixture.sharedWorkspace.name].sort()
      );
    } finally {
      await fixture.dispose();
    }
  });

  it('negative control: returns an empty list with no Workspace data for a non-member', async () => {
    const fixture = await createFixture();
    try {
      const listed = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.outsiderActor }
      );
      expect(listed.items).toEqual([]);
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(fixture.personalWorkspace.id);
      expect(serialized).not.toContain(fixture.sharedWorkspace.id);
      expect(serialized).not.toContain(fixture.sharedWorkspace.name);
    } finally {
      await fixture.dispose();
    }
  });
});
