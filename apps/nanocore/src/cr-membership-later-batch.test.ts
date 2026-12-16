import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from './auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import { OperationError } from './operation-error.js';
import * as retrievalKnowledge from './retrieval-knowledge-adapter.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import {
  createLaterBatchListFixture,
  type LaterBatchListFixture,
} from './test-support/cr-membership-later-batch-fixture.js';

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

/**
 * Deterministically removes `fixture.memberUserId` from `fixture.laterBatchWorkspace` (W5)
 * during the first 4-Workspace notebook preparation batch of `workspace.list`, before W5
 * begins preparation in batch 2.
 */
async function invokeListWithMemberRemovedFromLaterBatch(
  fixture: LaterBatchListFixture,
  callerActor: Actor
) {
  expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

  const originalPrepare = retrievalKnowledge.prepareAuthorizedWorkspaceNotebookRead;
  const started: string[] = [];
  let removed = false;

  const spy = vi
    .spyOn(retrievalKnowledge, 'prepareAuthorizedWorkspaceNotebookRead')
    .mockImplementation(async (input) => {
      started.push(input.workspaceId);
      const result = await originalPrepare(input);
      if (started.length === 4 && !removed) {
        removed = true;
        expect(started).not.toContain(fixture.laterBatchWorkspace.id);
        const removal = await fixture.invoke(
          'workspace.member-remove',
          {
            workspaceId: fixture.laterBatchWorkspace.id,
            targetUserId: fixture.memberUserId,
            expectedRevision: 1,
            requestId: randomUUID(),
          },
          { kind: 'public', actor: fixture.ownerActor }
        );
        expect(removal.member.status).toBe('removed');
      }
      return result;
    });

  try {
    const outcome = await captureOutcome(
      fixture.invoke('workspace.list', {}, { kind: 'public', actor: callerActor })
    );
    expect(removed).toBe(true);
    return { outcome, started };
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
});

// Owner: docs/core/policy.md (current user authority per effect), plan row fix-web-p2-1216.
describe('CR-MEMBERSHIP witness 4 (workspace.list later batch invalidation)', () => {
  it('returns all 5 Workspaces for the owner when another member is removed from W5 during batch 1', async () => {
    const fixture = await createLaterBatchListFixture({ joinMemberToAll: false });
    try {
      const { outcome } = await invokeListWithMemberRemovedFromLaterBatch(
        fixture,
        fixture.ownerActor
      );
      const listed = expectOperationSuccess(outcome);
      expect(listed.items.map((item) => item.workspace.id).sort()).toEqual(
        fixture.workspaces.map((workspace) => workspace.id).sort()
      );
      expect(listed.items.map((item) => item.workspace.name).sort()).toEqual(
        fixture.workspaces.map((workspace) => workspace.name).sort()
      );
    } finally {
      await fixture.dispose();
    }
  });

  it('returns the 4 remaining Workspaces with no W5 data for a member removed from W5 during batch 1', async () => {
    const fixture = await createLaterBatchListFixture({ joinMemberToAll: true });
    try {
      const { outcome } = await invokeListWithMemberRemovedFromLaterBatch(
        fixture,
        fixture.memberActor
      );
      const listed = expectOperationSuccess(outcome);
      const remaining = fixture.workspaces.filter(
        (workspace) => workspace.id !== fixture.laterBatchWorkspace.id
      );
      expect(listed.items.map((item) => item.workspace.id).sort()).toEqual(
        remaining.map((workspace) => workspace.id).sort()
      );
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(fixture.laterBatchWorkspace.id);
      expect(serialized).not.toContain(fixture.laterBatchWorkspace.name);
    } finally {
      await fixture.dispose();
    }
  });

  it('control: returns all 5 Workspaces for both owner and member when membership does not change', async () => {
    const fixture = await createLaterBatchListFixture({ joinMemberToAll: true });
    try {
      const expectedIds = fixture.workspaces.map((workspace) => workspace.id).sort();
      const expectedNames = fixture.workspaces.map((workspace) => workspace.name).sort();

      const ownerList = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.ownerActor }
      );
      expect(ownerList.items.map((item) => item.workspace.id).sort()).toEqual(expectedIds);
      expect(ownerList.items.map((item) => item.workspace.name).sort()).toEqual(expectedNames);

      const memberList = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.memberActor }
      );
      expect(memberList.items.map((item) => item.workspace.id).sort()).toEqual(expectedIds);
      expect(memberList.items.map((item) => item.workspace.name).sort()).toEqual(expectedNames);
    } finally {
      await fixture.dispose();
    }
  });
});
