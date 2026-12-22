import { type ActorRef, responsibleUserIdForActor } from '@openkit/protocol';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
} from './core-write-operation-table.js';

/**
 * On whose authority a storage operation runs.
 *
 * `user` is an authenticated person; the operation re-reads that person's current membership in its
 * own transaction. `core` is Core acting for itself (dispatch, recovery, sweeps, export after its own
 * admission); no request input may choose it.
 */
export type StorageCaller =
  | { readonly kind: 'core' }
  | {
      readonly kind: 'user';
      readonly userId: string;
      /** The person presented a currently usable administrator credential (A-POL-74, A-POL-80). */
      readonly isDeploymentAdministrator: boolean;
    };

/** Core's own authority. */
export const CORE_CALLER: StorageCaller = { kind: 'core' };

/** Validates a caller that crossed the worker boundary. */
export function parseStorageCaller(value: unknown): StorageCaller {
  const caller = value as Partial<Extract<StorageCaller, { kind: 'user' }>> | { kind: 'core' };
  if (caller?.kind === 'core') return CORE_CALLER;
  if (
    caller?.kind === 'user' &&
    typeof caller.userId === 'string' &&
    caller.userId.length > 0 &&
    typeof caller.isDeploymentAdministrator === 'boolean'
  ) {
    return {
      kind: 'user',
      userId: caller.userId,
      isDeploymentAdministrator: caller.isDeploymentAdministrator,
    };
  }
  throw new StorageOperationRefusalError('invalid_request', { check: 'caller', stage: 'validate' });
}

/**
 * Requires that the actor a command records is the person on whose authority it runs, or an Agent
 * that acts for that person. A record can then never name somebody who did not act.
 */
export function assertActorIsCaller(actor: ActorRef, caller: StorageCaller): void {
  if (caller.kind === 'user' && responsibleUserIdForActor(actor) !== caller.userId)
    throw new StorageOperationRefusalError('invalid_request', {
      check: 'actor',
      stage: 'validate',
    });
}

/** Current active membership revision of one User in one Workspace, or null. */
export function readActiveMemberRevision(
  tx: StorageReadTx,
  workspaceId: string,
  userId: string
): number | null {
  return (
    tx.get<{ readonly revision: number }>(
      `SELECT revision FROM workspace_members
       WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
      workspaceId,
      userId
    )?.revision ?? null
  );
}

/** Admits Core, a current active member, or a deployment administrator to one Workspace or its app. */
export function authorizeWorkspaceCaller(
  ctx: StorageReadContext,
  workspaceId: string,
  caller: StorageCaller
): StorageAuthorityDecision<StorageCaller> {
  const allowed =
    caller.kind === 'core' ||
    caller.isDeploymentAdministrator ||
    readActiveMemberRevision(ctx.workspaceTx ?? ctx.tx, workspaceId, caller.userId) !== null;
  return allowed
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: WORKSPACE_ACCESS_DENIED.code };
}

/** Admits Core or a deployment administrator to server-owned records in the Core database. */
export function authorizeServerCaller(
  caller: StorageCaller
): StorageAuthorityDecision<StorageCaller> {
  return caller.kind === 'core' || caller.isDeploymentAdministrator
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };
}

/** A private Thread is visible to its owner, an administrator, and Core; every other Thread to each admitted caller. */
export function mayReadThreadRecord(
  thread: { readonly visibility?: unknown; readonly privateOwnerUserId?: unknown },
  caller: StorageCaller
): boolean {
  return (
    caller.kind === 'core' ||
    caller.isDeploymentAdministrator ||
    thread.visibility !== 'private' ||
    thread.privateOwnerUserId === caller.userId
  );
}
