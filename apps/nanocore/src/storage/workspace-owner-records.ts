import { resolve } from 'node:path';
import { deriveEntityId, WorkspaceIdSchema } from '@openkit/protocol';
import { isCanonicalUserActive } from '../auth/canonical-user-records.js';
import {
  resolveWorkspaceAuthoritySnapshot,
  type WorkspaceMembershipSnapshot,
} from '../auth/identity-port.js';
import { insertInitialWorkspaceRegistry } from '../workspace-sharing.js';
import { type CoreDb, openCoreReadDb, readWorkspaceLifecycle } from './db.js';
import { runSingleFileTransaction } from './lifecycle-commit-p03.js';

/**
 * Resolves the current owner-only personal Workspace, retaining the original derivation for an absent binding.
 *
 * @param userId Canonical user id.
 * @param dataRoot Actual Core owner, when present; in-memory callers retain the initial derivation.
 * @returns Current bound personal Workspace id, or its original identity when no binding exists.
 */
export function quickChatWorkspaceIdForUser(userId: string, dataRoot?: string | null): string {
  const initialId = deriveEntityId('ws', ['quick_chat', userId]);
  if (!dataRoot) return initialId;
  const authority = resolveWorkspaceAuthoritySnapshot(dataRoot);
  if (authority && Object.hasOwn(authority.users, userId)) {
    return WorkspaceIdSchema.parse(authority.users[userId]!.personalWorkspaceId ?? initialId);
  }
  const core = openCoreReadDb(dataRoot);
  try {
    return resolvePersonalWorkspaceIdInDb(core, userId);
  } finally {
    core.sqlite.close();
  }
}

const workspaceInitializations = new WeakMap<object, Map<string, number>>();

/** Holds initial registration through W1 acknowledgement on the current coordinator. */
export function beginWorkspaceInitialization(coordinator: object, dataRoot: string): () => void {
  const counts = workspaceInitializations.get(coordinator) ?? new Map<string, number>();
  workspaceInitializations.set(coordinator, counts);
  const root = resolve(dataRoot);
  counts.set(root, (counts.get(root) ?? 0) + 1);
  return () => {
    const remaining = counts.get(root)! - 1;
    if (remaining) counts.set(root, remaining);
    else counts.delete(root);
  };
}

export async function runWorkspaceInitialization<T>(
  coordinator: object,
  dataRoot: string,
  operation: () => Promise<T>
): Promise<T> {
  const release = beginWorkspaceInitialization(coordinator, dataRoot);
  try {
    return await operation();
  } finally {
    release();
  }
}

/** Checks whether maintenance must leave a live initial registration in place. */
export function isWorkspaceInitializationPending(coordinator: object, dataRoot: string): boolean {
  return workspaceInitializations.get(coordinator)?.has(resolve(dataRoot)) ?? false;
}

/** Raised when owner provisioning encounters retained removal rather than first-use absence. */
export class WorkspaceOwnerMembershipRemovedError extends Error {
  public constructor() {
    super('Workspace owner membership has been removed.');
    this.name = 'WorkspaceOwnerMembershipRemovedError';
  }
}

/** Verifies the original owner in the published generation selected by Core. */
export function assertPublishedPersonalWorkspaceOwner(
  core: CoreDb,
  workspaceId: string,
  ownerUserId: string,
  snapshot: WorkspaceMembershipSnapshot | undefined
): void {
  const selected = readWorkspaceLifecycle(core.sqlite, workspaceId);
  if (
    !snapshot ||
    snapshot.dataRoot !== core.dataRoot ||
    snapshot.workspaceId !== workspaceId ||
    selected?.generation !== snapshot.generation ||
    selected.ownerId !== ownerUserId
  ) {
    throw new Error('Personal Workspace membership is unavailable.');
  }
  const member = snapshot.members.find((row) => row.user_id === ownerUserId);
  if (member?.status === 'removed') throw new WorkspaceOwnerMembershipRemovedError();
  if (member?.status !== 'active')
    throw new Error('Personal Workspace requires active owner membership.');
}

/**
 * Input for recording the owner membership edge of a workspace.
 */
export interface RecordWorkspaceOwnerMembershipInput {
  /** Core database used for server-scope identity records. */
  coreDb: CoreDb;
  /** Workspace id created by the workspace store. */
  workspaceId: string;
  /** Canonical owner user id. */
  ownerUserId: string;
  /** Current time override for deterministic tests. */
  now?: Date;
  /** False identifies a fresh MOVE registration; both kinds remain Restoring until W1. */
  publish?: boolean;
}

/** Reads the original derived-or-bound personal identity on the caller's actual Core connection. */
export function resolvePersonalWorkspaceIdInDb(
  core: Pick<CoreDb, 'sqlite'>,
  userId: string
): string {
  const row = core.sqlite
    .prepare('SELECT personal_workspace_id FROM users WHERE id = ?')
    .get(userId) as { personal_workspace_id: string | null } | undefined;
  return WorkspaceIdSchema.parse(
    row?.personal_workspace_id ?? deriveEntityId('ws', ['quick_chat', userId])
  );
}

/**
 * Records the initial workspace registry and adds owner membership without reviving removed access.
 * Write intent precedes current-fact reads so concurrent native writes use the bounded Core wait.
 * Membership removal must retain its row with `status = 'removed'`; deleting the row discards the tombstone.
 *
 * @param input Workspace owner membership input.
 * @throws WorkspaceOwnerMembershipRemovedError when the retained owner membership is removed.
 * @throws Error when the owner identity or active membership is contradictory.
 */
export function recordWorkspaceOwnerMembership(input: RecordWorkspaceOwnerMembershipInput): void {
  const now = (input.now ?? new Date()).toISOString();

  runSingleFileTransaction(
    input.coreDb.sqlite,
    () => ({ kind: 'proceed' as const, evidence: null }),
    () => {},
    () => {
      if (!isCanonicalUserActive(input.coreDb, input.ownerUserId)) {
        throw new Error('Workspace owner requires an active canonical user.');
      }

      const existing = input.coreDb.sqlite
        .prepare('SELECT owner_user_id, status FROM workspace_registry WHERE workspace_id = ?')
        .get(input.workspaceId) as { owner_user_id: string; status: string } | undefined;

      if (existing && existing.owner_user_id !== input.ownerUserId) {
        throw new Error('Workspace is already owned by another user.');
      }
      if (existing && existing.status !== 'active')
        throw new Error('Workspace owner requires an active registry.');

      insertInitialWorkspaceRegistry(
        input.coreDb,
        input.workspaceId,
        input.ownerUserId,
        now,
        input.publish ?? true
      );
    }
  );
}
