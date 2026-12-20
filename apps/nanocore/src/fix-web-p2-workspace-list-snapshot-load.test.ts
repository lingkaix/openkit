/// <reference lib="es2024.promise" />
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
 * Deterministically pauses the first `core.workspace-authority-read` (`mode: 'all'`) right after the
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
  const originalReadCore = client.readCoreSnapshotAtRoot.bind(client);
  const loadedSnapshots = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let pausedOnce = false;

  vi.spyOn(client, 'readCoreSnapshotAtRoot').mockImplementation((async (
    dataRoot: string,
    queryName: Parameters<typeof client.readCoreSnapshotAtRoot>[1],
    params: Parameters<typeof client.readCoreSnapshotAtRoot>[2],
    timeoutMs?: number
  ) => {
    const reply = await originalReadCore(dataRoot, queryName, params, timeoutMs);
    if (
      !pausedOnce &&
      queryName === 'core.workspace-authority-read' &&
      (params as { mode?: string }).mode === 'all'
    ) {
      pausedOnce = true;
      loadedSnapshots.resolve();
      await proceed.promise;
    }
    return reply;
  }) as typeof client.readCoreSnapshotAtRoot);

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

  it('MT-03: executes workspace.list authorization with a closed Main coreDb handle and zero writer coreSharing calls', async () => {
    const fixture = await createSnapshotLoadListFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
      const client = getControlStoreWorkerClient();
      const coreSharingSpy = vi.spyOn(client, 'coreSharing');
      // Closing Main's CoreDb handle forces any live Main authorization SQLite read to throw.
      fixture.closeMainCoreDb();

      const listed = await fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.memberActor }
      );
      expect(listed.items.map((item) => item.workspace.id).sort()).toEqual(
        [fixture.memberWorkspace.id, fixture.sharedWorkspace.id].sort()
      );
      expect(coreSharingSpy).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it('MT-05 A1: omits a Workspace removed during final list-mode product projection without failing the list', async () => {
    const fixture = await createSnapshotLoadListFixture();
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
      const client = getControlStoreWorkerClient();
      const originalReadWorkspace = client.readWorkspaceSnapshotAtRoot.bind(client);
      const pausedInListVerify = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      let pausedOnce = false;

      vi.spyOn(client, 'readWorkspaceSnapshotAtRoot').mockImplementation((async (
        dataRoot: string,
        workspaceId: string,
        queryName: Parameters<typeof client.readWorkspaceSnapshotAtRoot>[2],
        params: Parameters<typeof client.readWorkspaceSnapshotAtRoot>[3],
        timeoutMs?: number
      ) => {
        const reply = await originalReadWorkspace(
          dataRoot,
          workspaceId,
          queryName,
          params,
          timeoutMs
        );
        if (
          !pausedOnce &&
          queryName === 'workspace.product-projection' &&
          (params as { mode?: string }).mode === 'list'
        ) {
          pausedOnce = true;
          pausedInListVerify.resolve();
          await proceed.promise;
        }
        return reply;
      }) as typeof client.readWorkspaceSnapshotAtRoot);

      const listPromise = fixture.invoke(
        'workspace.list',
        {},
        { kind: 'public', actor: fixture.memberActor }
      );
      try {
        await pausedInListVerify.promise;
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

      const listed = await listPromise;
      expect(pausedOnce).toBe(true);
      expect(listed.items.map((item) => item.workspace.id)).toEqual([fixture.memberWorkspace.id]);
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(fixture.sharedWorkspace.id);
      expect(serialized).not.toContain(fixture.sharedWorkspace.name);
    } finally {
      await fixture.dispose();
    }
  });
});

describe('MT-05 A3: workspace.list fan-out at 65 real Workspaces (cap+1)', () => {
  let fixture: SnapshotLoadListFixture | undefined;
  let expectedIds: string[] = [];

  beforeAll(async () => {
    const createdFixture = await createSnapshotLoadListFixture();
    fixture = createdFixture;
    expectedIds = [createdFixture.ownerWorkspace.id, createdFixture.sharedWorkspace.id];
    const remaining = Array.from({ length: 63 }, (_, index) => index + 1);
    for (let offset = 0; offset < remaining.length; offset += 4) {
      const batch = await Promise.all(
        remaining.slice(offset, offset + 4).map((index) =>
          createdFixture.invoke(
            'workspace.create',
            {
              name: `Cap Scale Workspace ${String(index).padStart(2, '0')}`,
              requestId: randomUUID(),
            },
            { kind: 'public', actor: createdFixture.ownerActor }
          )
        )
      );
      expectedIds.push(...batch.map((workspace) => workspace.id));
    }
    expect(expectedIds).toHaveLength(65);
  }, 120_000);

  afterAll(async () => {
    const active = fixture;
    fixture = undefined;
    if (active) await active.dispose();
  }, 30_000);

  it('MT-05 A3: returns all 65 real Workspaces without saturating the 64-read client cap', async () => {
    expect(fixture).toBeDefined();
    expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

    const client = getControlStoreWorkerClient();
    const originalReadWorkspace = client.readWorkspaceSnapshotAtRoot.bind(client);
    let activeReads = 0;
    let peakConcurrentReads = 0;

    vi.spyOn(client, 'readWorkspaceSnapshotAtRoot').mockImplementation((async (
      dataRoot: string,
      workspaceId: string,
      queryName: Parameters<typeof client.readWorkspaceSnapshotAtRoot>[2],
      params: Parameters<typeof client.readWorkspaceSnapshotAtRoot>[3],
      timeoutMs?: number
    ) => {
      activeReads += 1;
      if (activeReads > peakConcurrentReads) peakConcurrentReads = activeReads;
      try {
        return await originalReadWorkspace(dataRoot, workspaceId, queryName, params, timeoutMs);
      } finally {
        activeReads -= 1;
      }
    }) as typeof client.readWorkspaceSnapshotAtRoot);

    const listed = await fixture!.invoke(
      'workspace.list',
      {},
      { kind: 'public', actor: fixture!.ownerActor }
    );
    expect(listed.items).toHaveLength(65);
    expect(listed.items.map((item) => item.workspace.id).sort()).toEqual([...expectedIds].sort());
    expect(peakConcurrentReads).toBeGreaterThan(0);
    expect(peakConcurrentReads).toBeLessThan(64);
  }, 30_000);
});
