import { fetchWorkerWorkspaceMembershipSnapshots } from './auth/workspace-membership-worker-read.js';
import { isScopeAdmitted } from './bootstrap/readiness.js';
import type { FsStore } from './lib/store.js';
import {
  getControlStoreWorkerClient,
  readWorkspaceLifecycleAtRoot,
} from './storage/control-store-worker-client.js';
import { type CoreDb, enterWorkspaceLifecycleTransition } from './storage/db.js';
import { readWorkspaceLifecycle } from './storage/lifecycle-commit-p03.js';
import type { ControlPrivateWorkspaceInput } from './storage/private-workspace-codecs.js';
import { nativeProductScope } from './storage/workspace-file-records.js';
import {
  assertPublishedPersonalWorkspaceOwner,
  beginWorkspaceInitialization,
  type RecordWorkspaceOwnerMembershipInput,
} from './storage/workspace-owner-records.js';

export {
  type RecordWorkspaceOwnerMembershipInput,
  recordWorkspaceOwnerMembership,
  WorkspaceOwnerMembershipRemovedError,
} from './storage/workspace-owner-records.js';

/** Publishes one exact Core stage; no Main SQL or filesystem work spans its acknowledgement. */
async function publishPrivateWorkspace(
  core: CoreDb,
  input: ControlPrivateWorkspaceInput
): Promise<string | null> {
  const client = getControlStoreWorkerClient();
  const scope = nativeProductScope(core.dataRoot, { kind: 'server' });
  const path = scope.path;
  const database = `core:${path}`;
  const releaseProjection =
    'workspaceId' in input && typeof input.workspaceId === 'string'
      ? enterWorkspaceLifecycleTransition(core.dataRoot, input.workspaceId)
      : undefined;
  try {
    await client.open({
      database,
      path,
      dataRoot: core.dataRoot,
      create: false,
      initialize: 'core',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    return await client.privateWorkspace(database, input);
  } finally {
    releaseProjection?.();
  }
}

/** Reserves ordinary ownership without admitting Workspace readers. */
export async function reserveWorkspaceOwnerMembership(
  input: RecordWorkspaceOwnerMembershipInput
): Promise<void> {
  await publishPrivateWorkspace(input.coreDb, {
    action: 'register',
    userId: input.ownerUserId,
    workspaceId: input.workspaceId,
    at: (input.now ?? new Date()).toISOString(),
  });
}

/** Joins original registration and publishes the verified gen1 through the Core-owned W1 writer. */
export async function publishWorkspaceOwnerMembership(
  input: RecordWorkspaceOwnerMembershipInput & { readonly reserved?: true }
): Promise<void> {
  if (!input.reserved) await reserveWorkspaceOwnerMembership(input);
  const fact = readWorkspaceLifecycleAtRoot(input.coreDb.dataRoot, input.workspaceId);
  if (fact && fact.generation !== null) return;
  await publishPrivateWorkspace(input.coreDb, {
    action: 'activate',
    userId: input.ownerUserId,
    workspaceId: input.workspaceId,
    at: (input.now ?? new Date()).toISOString(),
  });
}

/** Input for ensuring one active user's built-in personal Workspace. */
export interface EnsureUserQuickChatWorkspaceInput {
  /** Core database that owns canonical user and Workspace relationships. */
  coreDb: CoreDb;
  /** Shared process-level Workspace store. */
  store: FsStore;
  /** Active canonical user that owns the private Workspace. */
  userId: string;
}

/**
 * Reserves owner membership and publishes the user's built-in personal Workspace through W1.
 *
 * @param input Canonical user, Core relationship store, and shared Workspace store.
 * @returns Resolves after provisioning, or without opening a known unavailable home whose Core ownership remains valid.
 * @throws WorkspaceOwnerMembershipRemovedError when the retained owner membership is removed.
 * @throws Error when the user is inactive or the reserved Workspace identity is contradictory.
 */
export async function ensureUserQuickChatWorkspace(
  input: EnsureUserQuickChatWorkspaceInput
): Promise<void> {
  const release = beginWorkspaceInitialization(
    getControlStoreWorkerClient(),
    input.coreDb.dataRoot
  );
  try {
    // The native deciding section reserves one successor before physical publication can begin.
    // Its covering ACK keeps concurrent and restarted callers on that same selected identity.
    const workspaceId = await publishPrivateWorkspace(input.coreDb, {
      action: 'reserve',
      userId: input.userId,
    });
    if (!workspaceId) throw new Error('Personal Workspace reservation returned no identity.');
    const registry = input.coreDb.sqlite
      .prepare('SELECT owner_user_id AS ownerUserId FROM workspace_registry WHERE workspace_id = ?')
      .get(workspaceId) as { ownerUserId: string } | undefined;
    if (!isScopeAdmitted(input.coreDb.dataRoot, 'workspace', workspaceId)) {
      if (registry?.ownerUserId !== input.userId)
        throw new Error('Personal Workspace ownership is unavailable or contradictory.');
      // Valid Core relationships permit authentication, but never replace a quarantined home.
      return;
    }
    const selected = readWorkspaceLifecycle(input.coreDb.sqlite, workspaceId);
    if (selected?.generation != null) {
      const [snapshot] = await fetchWorkerWorkspaceMembershipSnapshots(input.coreDb, {
        mode: 'workspace',
        workspaceId,
        memberUserIds: [input.userId],
      });
      assertPublishedPersonalWorkspaceOwner(input.coreDb, workspaceId, input.userId, snapshot);
    }
    await input.store.ensureQuickChatWorkspace(input.userId, {
      workspaceId,
      publish: async () => {
        await publishPrivateWorkspace(input.coreDb, {
          action: 'bind',
          userId: input.userId,
          expectedWorkspaceId: workspaceId,
          workspaceId,
          at: new Date().toISOString(),
        });
      },
    });
  } finally {
    release();
  }
}
