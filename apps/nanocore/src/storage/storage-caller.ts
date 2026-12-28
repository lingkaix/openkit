import { type ActorRef, responsibleUserIdForActor, type Thread } from '@openkit/protocol';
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
      /** What the resource Policy closes to some people. Admission sets it, also for an administrator. */
      readonly closed?: ClosedThreads | undefined;
    };

/** A person who acts for themself. */
export type UserStorageCaller = Extract<StorageCaller, { readonly kind: 'user' }>;

/** Threads that a resource Policy closes, although their visibility alone would show them. */
export interface ClosedThreads {
  /** Threads that are closed to this call. */
  readonly threadIds: readonly string[];
  /** Threads that only some members may read, also when this caller is one of them. */
  readonly restrictedThreadIds: readonly string[];
  /** Workspaces whose Policy cannot be read now. None of their Threads is open. */
  readonly workspaceIds: readonly string[];
  /**
   * Active managed-boundary root Thread IDs that govern each restricted Thread (itself and any
   * managed ancestors). When present, `mayPassOn` compares these exact boundary root sets so
   * siblings, parent Goals, and grandchildren inside one boundary can pass content while narrower
   * boundaries stay contained.
   */
  readonly restrictedBoundaries?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** Explicit empty closed-Thread set for an admitted caller in a Workspace with no managed boundaries. */
export const EMPTY_CLOSED_THREADS: ClosedThreads = {
  threadIds: [],
  restrictedThreadIds: [],
  workspaceIds: [],
  restrictedBoundaries: {},
};

/** Core's own authority. */
export const CORE_CALLER = { kind: 'core' } as const satisfies StorageCaller;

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
      ...(caller.closed === undefined ? {} : { closed: parseClosedThreads(caller.closed) }),
    };
  }
  throw new StorageOperationRefusalError('invalid_request', { check: 'caller', stage: 'validate' });
}

/** Whether a caller may read less now than what an earlier read on the same authority could reach. */
export function mayReadLess(now: StorageCaller, before: StorageCaller): boolean {
  if (now.kind === 'core' || before.kind === 'core') return now.kind !== before.kind;
  const isNew = (closed: 'threadIds' | 'workspaceIds') =>
    now.closed?.[closed].some((id) => !before.closed?.[closed].includes(id)) ?? false;
  return (
    (before.isDeploymentAdministrator && !now.isDeploymentAdministrator) ||
    isNew('threadIds') ||
    isNew('workspaceIds')
  );
}

function parseClosedThreads(value: ClosedThreads): ClosedThreads {
  const { threadIds, restrictedThreadIds, workspaceIds, restrictedBoundaries } = value;
  const ids = (list: unknown) =>
    Array.isArray(list) && list.every((id) => typeof id === 'string' && id.length > 0);
  if (ids(threadIds) && ids(restrictedThreadIds) && ids(workspaceIds)) {
    if (restrictedBoundaries === undefined) {
      return { threadIds, restrictedThreadIds, workspaceIds };
    }
    if (
      typeof restrictedBoundaries === 'object' &&
      restrictedBoundaries !== null &&
      !Array.isArray(restrictedBoundaries)
    ) {
      const parsedBoundaries: Record<string, readonly string[]> = {};
      for (const [threadId, roots] of Object.entries(restrictedBoundaries)) {
        if (threadId.length === 0 || !ids(roots)) {
          throw new StorageOperationRefusalError('invalid_request', {
            check: 'caller',
            stage: 'validate',
          });
        }
        parsedBoundaries[threadId] = roots;
      }
      return {
        threadIds,
        restrictedThreadIds,
        workspaceIds,
        restrictedBoundaries: parsedBoundaries,
      };
    }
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

/** The facts of a Thread that decide who reads it. */
interface ThreadReaders {
  readonly id: string;
  readonly owner: Thread['owner'];
  readonly parentThreadId?: string | null | undefined;
  readonly visibility?: unknown;
  readonly privateOwnerUserId?: unknown;
}

const isOneOf = (ids: readonly string[], { id, parentThreadId }: ThreadReaders): boolean =>
  ids.includes(id) || (parentThreadId != null && ids.includes(parentThreadId));

function boundariesOf(thread: ThreadReaders, closed: ClosedThreads): readonly string[] | null {
  if (thread.owner.kind === 'workspace' && closed.workspaceIds.includes(thread.owner.workspaceId)) {
    return null;
  }
  const byThread = closed.restrictedBoundaries;
  if (byThread !== undefined) {
    const direct = byThread[thread.id];
    if (direct !== undefined) return direct;
    if (thread.parentThreadId != null) {
      const inherited = byThread[thread.parentThreadId];
      if (inherited !== undefined) return inherited;
    }
    if (isOneOf(closed.restrictedThreadIds, thread)) {
      return closed.restrictedThreadIds.filter((id) => isOneOf([id], thread));
    }
    return [];
  }
  return closed.restrictedThreadIds.filter((id) => isOneOf([id], thread));
}

/**
 * Whether every member of its Workspace may read a Thread. Only then may what it holds reach work
 * that every member can read; that one caller may read it is not enough. Core acting for nobody
 * and callers whose closed Threads were not loaded never pass.
 */
export function isOpenToEveryMember(thread: ThreadReaders, caller: StorageCaller): boolean {
  if (caller.kind !== 'user' || !caller.closed || thread.visibility === 'private') return false;
  const boundaries = boundariesOf(thread, caller.closed);
  return boundaries !== null && boundaries.length === 0;
}

/**
 * Whether what one Thread holds may go into another that the Workspace can see: everybody who reads
 * there may read it here too. A private conversation passes nothing on. Core acting for nobody and
 * callers whose closed Threads were not loaded never pass.
 */
export function mayPassOn(from: ThreadReaders, to: ThreadReaders, caller: StorageCaller): boolean {
  if (caller.kind !== 'user' || !caller.closed || from.visibility === 'private') return false;
  const fromBoundaries = boundariesOf(from, caller.closed);
  const toBoundaries = boundariesOf(to, caller.closed);
  if (!fromBoundaries || !toBoundaries) return false;
  return fromBoundaries.every((rootId) => toBoundaries.includes(rootId));
}

/**
 * Whether a caller may read a Thread and everything that belongs to it.
 *
 * A private Thread is open to its owner and to an administrator, every other Thread to each admitted
 * caller. A resource Policy can close any of them, also to an administrator. A user caller whose
 * closed Threads were not loaded counts as not allowed, never as open.
 */
export function mayReadThreadRecord(thread: ThreadReaders, caller: StorageCaller): boolean {
  if (caller.kind === 'core') return true;
  const { closed } = caller;
  if (!closed) return false;
  if (
    isOneOf(closed.threadIds, thread) ||
    (thread.owner.kind === 'workspace' && closed.workspaceIds.includes(thread.owner.workspaceId))
  )
    return false;
  return (
    caller.isDeploymentAdministrator ||
    thread.visibility !== 'private' ||
    thread.privateOwnerUserId === caller.userId
  );
}
