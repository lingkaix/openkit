import { fetchWorkerWorkspaceMembershipSnapshots } from './auth/workspace-membership-worker-read.js';
import { isScopeAdmitted } from './bootstrap/readiness.js';
import { OperationError } from './operation-error.js';
import { type CoreDb, readWorkspaceLifecycle, readWorkspaceLifecycleAtRoot } from './storage/db.js';
import type { ControlPrivateWorkspaceInput } from './storage/private-workspace-codecs.js';
import {
  assertPublishedPersonalWorkspaceOwner,
  type RecordWorkspaceOwnerMembershipInput,
} from './storage/workspace-owner-records.js';

export {
  type RecordWorkspaceOwnerMembershipInput,
  recordWorkspaceOwnerMembership,
  WorkspaceOwnerMembershipRemovedError,
} from './storage/workspace-owner-records.js';

/** Typed callback supplied by Workspace/History when publishing a personal Workspace home. */
export interface QuickChatWorkspacePublisher {
  ensureQuickChatWorkspace(
    userId: string,
    options: { readonly workspaceId: string; readonly publish: () => Promise<void> }
  ): Promise<unknown>;
}

/**
 * Publishes one Core Workspace lifecycle stage (RG-A2).
 *
 * Workspace owns `workspace_registry` mutations via its lifecycle binding (N1). Until N1 exposes
 * the registered off-Main Workspace private-provisioning operation, refuse fail-closed with a
 * typed error rather than writing `workspace_registry` from Identity or returning false success.
 */
async function publishPrivateWorkspace(
  _core: CoreDb,
  _input: ControlPrivateWorkspaceInput
): Promise<string | null> {
  throw new OperationError(
    'workspace_storage_unavailable',
    'Workspace provisioning operation is not wired yet (RG-A2).',
    503
  );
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
  /** Shared Workspace publisher when available. */
  store?: QuickChatWorkspacePublisher | undefined;
  /** Active canonical user that owns the private Workspace. */
  userId: string;
}

/**
 * Reserves owner membership and publishes the user's built-in personal Workspace through W1 (RG-A2).
 */
export async function ensureUserQuickChatWorkspace(
  input: EnsureUserQuickChatWorkspaceInput
): Promise<void> {
  const workspaceId = await publishPrivateWorkspace(input.coreDb, {
    action: 'reserve',
    userId: input.userId,
  });
  if (!workspaceId) throw new Error('Personal Workspace reservation returned no identity.');
  const registry = input.coreDb.sqlite
    .prepare('SELECT owner_user_id AS ownerUserId FROM workspace_registry WHERE workspace_id = ?')
    .get(workspaceId) as { ownerUserId: string } | undefined;
  if (!isScopeAdmitted(input.coreDb.dataRoot, 'workspace', workspaceId)) {
    if (registry?.ownerUserId !== input.userId) {
      throw new Error('Personal Workspace ownership is unavailable or contradictory.');
    }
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
  if (!input.store) {
    throw new OperationError(
      'workspace_storage_unavailable',
      'Workspace publisher is unavailable.',
      503
    );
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
}
