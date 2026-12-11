import { allocateEntityId, deriveEntityId, WorkspaceIdSchema } from '@openkit/protocol';
import { isCanonicalUserActive } from '../auth/canonical-user-records.js';
import { insertInitialWorkspaceMember } from '../auth/identity-port.js';
import { insertInitialWorkspaceRegistry } from '../workspace-sharing.js';
import type { CoreDb } from './db.js';

/** Raised when owner provisioning encounters retained removal rather than first-use absence. */
export class WorkspaceOwnerMembershipRemovedError extends Error {
  public constructor() {
    super('Workspace owner membership has been removed.');
    this.name = 'WorkspaceOwnerMembershipRemovedError';
  }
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
  /** False leaves a fresh MOVE target in Restoring until W1 publishes generation 1. */
  publish?: boolean;
  /** Additional initial target member ids for MOVE import. */
  memberUserIds?: readonly string[];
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

/** Reserves the original successor before physical publication, on the deciding Core connection. */
export function reservePersonalWorkspaceInDb(
  core: CoreDb,
  userId: string,
  setPersonalWorkspaceId: (core: CoreDb, userId: string, workspaceId: string) => void
): string {
  return core.sqlite
    .transaction(() => {
      if (!isCanonicalUserActive(core, userId))
        throw new Error('Personal workspace requires an active canonical user.');
      const currentId = resolvePersonalWorkspaceIdInDb(core, userId);
      const registry = core.sqlite
        .prepare(
          'SELECT status, owner_user_id AS ownerUserId FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(currentId) as { status: string; ownerUserId: string } | undefined;
      if (registry && registry.ownerUserId !== userId)
        throw new Error('Personal Workspace ownership is contradictory.');
      const membership = core.sqlite
        .prepare('SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .get(currentId, userId) as { status: string } | undefined;
      if (membership?.status === 'removed') throw new WorkspaceOwnerMembershipRemovedError();
      if (registry && membership?.status !== 'active')
        throw new Error('Personal Workspace requires active owner membership.');
      if (registry?.status === 'retired') {
        const successor = allocateEntityId('ws');
        setPersonalWorkspaceId(core, userId, successor);
        return successor;
      }
      if (registry && registry.status !== 'active')
        throw new Error('Personal Workspace requires an active registry.');
      return currentId;
    })
    .immediate();
}

/** Binds only the still-selected physical home and joins its original registration tuple. */
export function bindPersonalWorkspaceInDb(
  core: CoreDb,
  userId: string,
  expectedWorkspaceId: string,
  workspaceId: string,
  now: Date
): void {
  core.sqlite
    .transaction(() => {
      if (
        resolvePersonalWorkspaceIdInDb(core, userId) !== workspaceId ||
        workspaceId !== expectedWorkspaceId
      )
        throw new Error('Current personal Workspace binding changed.');
      recordWorkspaceOwnerMembership({ coreDb: core, ownerUserId: userId, workspaceId, now });
    })
    .immediate();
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

  input.coreDb.sqlite
    .transaction(() => {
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
      insertInitialWorkspaceMember(
        input.coreDb,
        input.workspaceId,
        input.ownerUserId,
        now,
        input.publish === false ? 'move' : 'owner'
      );
      for (const userId of new Set(input.memberUserIds ?? [])) {
        if (userId === input.ownerUserId) continue;
        insertInitialWorkspaceMember(input.coreDb, input.workspaceId, userId, now, 'move');
      }

      const ownerMembership = input.coreDb.sqlite
        .prepare(
          `SELECT status
         FROM workspace_members
         WHERE workspace_id = ? AND user_id = ?`
        )
        .get(input.workspaceId, input.ownerUserId) as { status: string } | undefined;
      if (ownerMembership?.status === 'removed') throw new WorkspaceOwnerMembershipRemovedError();
      if (ownerMembership?.status !== 'active') {
        throw new Error('Workspace owner requires an active membership.');
      }
    })
    .immediate();
}
