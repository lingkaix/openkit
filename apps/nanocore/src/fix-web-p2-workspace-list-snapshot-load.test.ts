/// <reference lib="es2024.promise" />
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from './auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import { OperationError } from './operation-error.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import {
  createSnapshotLoadListFixture,
  type SnapshotLoadListFixture,
} from './test-support/fix-web-p2-snapshot-load-fixture.js';

/**
 * Deterministically pauses the first `workspace.membership.query` (`mode: 'all'`) right after the
 * Storage Worker returns snapshots and before `runWithWorkspaceMembershipContext` installs them,
 * runs `workspace.member-remove` on `sharedWorkspace` to invalidate that Workspace mid-load, then
 * releases the paused load.
 */
async function invokeListWithConcurrentMemberRemoveDuringSnapshotLoad(
  fixture: SnapshotLoadListFixture,
  actor: Actor
) {
  expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

  const client = getControlStoreWorkerClient();
  const originalCoreSharing = client.coreSharing.bind(client);
  const loadedSnapshots = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let pausedOnce = false;

  vi.spyOn(client, 'coreSharing').mockImplementation(async (database, command) => {
    const reply = await originalCoreSharing(database, command);
    if (!pausedOnce && command.command === 'workspace.membership.query' && command.mode === 'all') {
      pausedOnce = true;
      loadedSnapshots.resolve();
      await proceed.promise;
    }
    return reply;
  });

  const listPromise = fixture.invoke('workspace.list', {}, { kind: 'public', actor });
  try {
    await loadedSnapshots.promise;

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
  return outcome.value;
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
});

// Owner: docs/core/policy.md (current user authority per effect), plan row fix-web-p2-1216.
describe('FIX-WEB-P2 witness 2 (workspace.list concurrent snapshot invalidation during load)', () => {
  it('returns both Workspaces for an unaffected owner when a concurrent member-remove invalidates one Workspace mid-load', async () => {
    const fixture = await createSnapshotLoadListFixture();
    try {
      const listed = await invokeListWithConcurrentMemberRemoveDuringSnapshotLoad(
        fixture,
        fixture.ownerActor
      );

      expect(listed.items.map((item) => item.workspace.id).sort()).toEqual(
        [fixture.ownerWorkspace.id, fixture.sharedWorkspace.id].sort()
      );
      expect(listed.items.map((item) => item.workspace.name).sort()).toEqual(
        [fixture.ownerWorkspace.name, fixture.sharedWorkspace.name].sort()
      );
    } finally {
      await fixture.dispose();
    }
  });

  it('returns only the remaining Workspace and no data of the lost Workspace for the removed member mid-load', async () => {
    const fixture = await createSnapshotLoadListFixture();
    try {
      const listed = await invokeListWithConcurrentMemberRemoveDuringSnapshotLoad(
        fixture,
        fixture.memberActor
      );

      expect(listed.items.map((item) => item.workspace.id)).toEqual([fixture.memberWorkspace.id]);
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(fixture.sharedWorkspace.id);
      expect(serialized).not.toContain(fixture.sharedWorkspace.name);
      expect(serialized).not.toContain(fixture.ownerWorkspace.id);
      expect(serialized).not.toContain(fixture.ownerWorkspace.name);
    } finally {
      await fixture.dispose();
    }
  });

  it('control: returns all currently authorized Workspaces when membership does not change', async () => {
    const fixture = await createSnapshotLoadListFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const ownerListed = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.ownerActor }
      );
      expect(ownerListed.items.map((item) => item.workspace.id).sort()).toEqual(
        [fixture.ownerWorkspace.id, fixture.sharedWorkspace.id].sort()
      );

      const memberListed = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.memberActor }
      );
      expect(memberListed.items.map((item) => item.workspace.id).sort()).toEqual(
        [fixture.memberWorkspace.id, fixture.sharedWorkspace.id].sort()
      );

      const outsiderListed = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.outsiderActor }
      );
      expect(outsiderListed.items).toEqual([]);
      const serialized = JSON.stringify(outsiderListed);
      expect(serialized).not.toContain(fixture.ownerWorkspace.id);
      expect(serialized).not.toContain(fixture.sharedWorkspace.id);
      expect(serialized).not.toContain(fixture.memberWorkspace.id);
    } finally {
      await fixture.dispose();
    }
  });
});
