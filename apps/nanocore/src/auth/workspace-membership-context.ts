import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkspaceInvitation, WorkspaceMember } from '@openkit/app-api-schemas';
import { asc, eq } from 'drizzle-orm';
import type { WorkspaceDb } from '../storage/lifecycle-commit-p03.js';
import { workspaceInvitations, workspaceMembers } from '../storage/schema/workspace-membership.js';

/** Durable Workspace DB row shape for one membership record. */
export interface WorkspaceMemberRowData {
  readonly workspace_id: string;
  readonly user_id: string;
  readonly status: 'active' | 'removed';
  readonly invitation_id: string | null;
  readonly joined_at: string;
  readonly removed_at: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Durable Workspace DB row shape for one invitation record. */
export interface WorkspaceInvitationRowData {
  readonly invitation_id: string;
  readonly workspace_id: string;
  readonly invitee_user_id: string;
  readonly inviter_user_id: string;
  readonly status: 'pending' | 'accepted' | 'declined' | 'revoked';
  readonly expires_at: string;
  readonly accepted_at: string | null;
  readonly declined_at: string | null;
  readonly revoked_at: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Authoritative snapshot of one Workspace generation's membership & invitations read on the Worker. */
export interface WorkspaceMembershipSnapshot {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly generation: number;
  readonly members: readonly WorkspaceMemberRowData[];
  readonly invitations: readonly WorkspaceInvitationRowData[];
}

/** Request-scoped Worker-fetched membership snapshots bound via AsyncLocalStorage. */
export interface WorkspaceMembershipReadContext {
  readonly dataRoot: string;
  readonly snapshots: ReadonlyMap<string, WorkspaceMembershipSnapshot>;
  readonly scannedAllWorkspaces: boolean;
}

/** Worker-side synchronous reader registered only in the Storage Worker or offline test-support. */
export interface WorkspaceMembershipSyncReader {
  readWorkspaceSnapshot(
    dataRoot: string,
    workspaceId: string,
    generation: number
  ): WorkspaceMembershipSnapshot | null;
  closeHandle(dataRoot: string, workspaceId?: string): void;
}

/** Receipt written atomically inside a Workspace DB membership/invitation transaction. */
export interface WorkspaceMembershipReceiptInput {
  readonly key: string;
  readonly command: string;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Worker-side synchronous writer registered only in the Storage Worker or offline test-support. */
export interface WorkspaceMembershipSyncWriter {
  writeInvitation(
    dataRoot: string,
    generation: number,
    input:
      | {
          readonly action: 'create';
          readonly workspaceId: string;
          readonly inviterUserId: string;
          readonly inviteeUserId: string;
          readonly now: Date;
          readonly receipt?: WorkspaceMembershipReceiptInput;
        }
      | {
          readonly action: 'accept';
          readonly workspaceId: string;
          readonly ownerUserId: string;
          readonly invitationId: string;
          readonly inviteeUserId: string;
          readonly expectedRevision: number;
          readonly now: Date;
          readonly receipt?: WorkspaceMembershipReceiptInput;
        }
      | {
          readonly action: 'decline';
          readonly workspaceId: string;
          readonly invitationId: string;
          readonly inviteeUserId: string;
          readonly expectedRevision: number;
          readonly now: Date;
          readonly receipt?: WorkspaceMembershipReceiptInput;
        }
      | {
          readonly action: 'revoke';
          readonly workspaceId: string;
          readonly invitationId: string;
          readonly expectedRevision: number;
          readonly now: Date;
          readonly receipt?: WorkspaceMembershipReceiptInput;
        }
  ):
    | { readonly kind: 'created'; readonly invitation: WorkspaceInvitation }
    | {
        readonly kind: 'accepted';
        readonly invitation: WorkspaceInvitation;
        readonly member: WorkspaceMember;
      }
    | { readonly kind: 'declined'; readonly invitation: WorkspaceInvitation }
    | { readonly kind: 'revoked'; readonly invitation: WorkspaceInvitation }
    | { readonly kind: 'invitation_not_pending'; readonly invitation: WorkspaceInvitation }
    | { readonly kind: 'revision_conflict'; readonly invitation: WorkspaceInvitation }
    | { readonly kind: 'denied' };
  admitMember(
    dataRoot: string,
    generation: number,
    input: {
      readonly workspaceId: string;
      readonly userId: string;
      readonly ownerUserId: string;
      readonly invitationId: string | null;
      readonly nowIso: string;
      readonly allowRejoin: boolean;
      readonly revokePendingInvites?: boolean;
    }
  ): { readonly member: WorkspaceMember; readonly changed: boolean };
  removeMember(
    dataRoot: string,
    generation: number,
    input: {
      readonly workspaceId: string;
      readonly ownerUserId: string;
      readonly memberUserId: string;
      readonly expectedRevision: number;
      readonly nowIso: string;
      readonly receipt?: WorkspaceMembershipReceiptInput;
    }
  ):
    | { readonly kind: 'removed'; readonly member: WorkspaceMember }
    | { readonly kind: 'owner_transfer_required' }
    | { readonly kind: 'revision_conflict'; readonly member: WorkspaceMember }
    | { readonly kind: 'denied' };
}

const requestMembershipStorage = new AsyncLocalStorage<WorkspaceMembershipReadContext>();
const primedSnapshots = new Map<string, WorkspaceMembershipSnapshot>();
let registeredReader: WorkspaceMembershipSyncReader | null = null;
let registeredWriter: WorkspaceMembershipSyncWriter | null = null;

function cacheKey(dataRoot: string, workspaceId: string): string {
  return `${dataRoot}\0${workspaceId}`;
}

/** Runs an HTTP or async operation inside Worker-fetched Workspace membership snapshots. */
export function runWithWorkspaceMembershipContext<T>(
  context: WorkspaceMembershipReadContext,
  fn: () => T
): T {
  for (const snapshot of context.snapshots.values()) {
    primedSnapshots.set(cacheKey(snapshot.dataRoot, snapshot.workspaceId), snapshot);
  }
  return requestMembershipStorage.run(context, fn);
}

/** Records a fresh Worker-fetched snapshot for one exact (dataRoot, workspaceId, generation). */
export function primeWorkspaceMembershipSnapshot(snapshot: WorkspaceMembershipSnapshot): void {
  primedSnapshots.set(cacheKey(snapshot.dataRoot, snapshot.workspaceId), snapshot);
}

/** Drops cached membership snapshots and closes any Worker read handle on generation switch or mutation. */
export function invalidateWorkspaceMembershipSnapshot(
  dataRoot: string,
  workspaceId?: string
): void {
  if (workspaceId !== undefined) {
    primedSnapshots.delete(cacheKey(dataRoot, workspaceId));
  } else {
    const prefix = `${dataRoot}\0`;
    for (const key of primedSnapshots.keys()) {
      if (key.startsWith(prefix)) primedSnapshots.delete(key);
    }
  }
  registeredReader?.closeHandle(dataRoot, workspaceId);
}

/** Registers the Worker-only (or test-support) Workspace DB reader without importing SQLite on Main. */
export function registerWorkspaceMembershipReader(reader: WorkspaceMembershipSyncReader): void {
  registeredReader = reader;
}

/** Registers the Worker-only (or test-support) Workspace DB writer without importing SQLite on Main. */
export function registerWorkspaceMembershipWriter(writer: WorkspaceMembershipSyncWriter): void {
  registeredWriter = writer;
}

/** Returns the registered Identity P04 Workspace-DB writer (available inside Storage Worker / test-support). */
export function requireWorkspaceMembershipWriter(): WorkspaceMembershipSyncWriter {
  if (!registeredWriter) {
    throw new Error(
      'Identity Workspace membership writer is only available on the Storage Worker.'
    );
  }
  return registeredWriter;
}

/** Returns true when a Worker-thread or test-support synchronous reader is registered. */
export function hasRegisteredWorkspaceMembershipReader(): boolean {
  return registeredReader !== null;
}

/**
 * Resolves the membership snapshot for one Workspace at its exact admitted Core generation.
 * Never opens a Workspace DB synchronously on the HTTP Main thread.
 */
export function resolveWorkspaceMembershipSnapshot(
  dataRoot: string,
  workspaceId: string,
  generation: number | null
): WorkspaceMembershipSnapshot | null {
  if (generation === null || !Number.isSafeInteger(generation) || generation < 1) {
    return null;
  }
  const requestCtx = requestMembershipStorage.getStore();
  if (requestCtx && requestCtx.dataRoot === dataRoot) {
    const fromRequest = requestCtx.snapshots.get(workspaceId);
    if (fromRequest && fromRequest.generation === generation) {
      return fromRequest;
    }
    if (requestCtx.scannedAllWorkspaces) {
      return null;
    }
  }
  if (registeredReader) {
    const live = registeredReader.readWorkspaceSnapshot(dataRoot, workspaceId, generation);
    if (live) primedSnapshots.set(cacheKey(dataRoot, workspaceId), live);
    return live;
  }
  const cached = primedSnapshots.get(cacheKey(dataRoot, workspaceId));
  if (cached && cached.generation === generation) {
    return cached;
  }
  return null;
}

/** Resolves snapshots across all visible Workspaces using Worker-scanned context or Worker reader. */
export function resolveAllWorkspaceMembershipSnapshots(
  dataRoot: string,
  visibleWorkspaces: readonly { readonly workspaceId: string; readonly generation: number }[]
): WorkspaceMembershipSnapshot[] {
  const results: WorkspaceMembershipSnapshot[] = [];
  for (const entry of visibleWorkspaces) {
    const snapshot = resolveWorkspaceMembershipSnapshot(
      dataRoot,
      entry.workspaceId,
      entry.generation
    );
    if (snapshot) results.push(snapshot);
  }
  return results;
}

/** Projects one durable Workspace DB membership row with the Core registry owner id. */
export function projectWorkspaceMemberRow(
  row: WorkspaceMemberRowData,
  ownerUserId: string
): WorkspaceMember {
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    status: row.status,
    isOwner: row.status === 'active' && row.user_id === ownerUserId,
    invitationId: row.invitation_id,
    joinedAt: row.joined_at,
    removedAt: row.removed_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as WorkspaceMember;
}

/** Projects one durable Workspace DB invitation row with deadline-derived effective expiry. */
export function projectWorkspaceInvitationRow(
  row: WorkspaceInvitationRowData,
  now: Date
): WorkspaceInvitation {
  const expiresAt = Date.parse(row.expires_at);
  const effectiveStatus =
    row.status === 'pending' && (!Number.isFinite(expiresAt) || expiresAt <= now.getTime())
      ? 'expired'
      : row.status;
  return {
    invitationId: row.invitation_id,
    workspaceId: row.workspace_id,
    inviteeUserId: row.invitee_user_id,
    inviterUserId: row.inviter_user_id,
    effectiveStatus,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    declinedAt: row.declined_at,
    revokedAt: row.revoked_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as WorkspaceInvitation;
}

/** Reads durable Workspace DB membership rows for W8 deletion closure via Drizzle (Identity owner). */
export function listWorkspaceDeletionMembershipClosureRows(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): WorkspaceMemberRowData[] {
  return workspaceDb.db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(workspaceMembers.userId))
    .all()
    .map((row) => ({
      workspace_id: row.workspaceId,
      user_id: row.userId,
      status: row.status,
      invitation_id: row.invitationId,
      joined_at: row.joinedAt,
      removed_at: row.removedAt,
      revision: row.revision,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    }));
}

/** Reads durable Workspace DB invitation rows for W8 deletion closure via Drizzle (Identity owner). */
export function listWorkspaceDeletionInvitationClosureRows(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): WorkspaceInvitationRowData[] {
  return workspaceDb.db
    .select()
    .from(workspaceInvitations)
    .where(eq(workspaceInvitations.workspaceId, workspaceId))
    .orderBy(asc(workspaceInvitations.invitationId))
    .all()
    .map((row) => ({
      invitation_id: row.invitationId,
      workspace_id: row.workspaceId,
      invitee_user_id: row.inviteeUserId,
      inviter_user_id: row.inviterUserId,
      status: row.status,
      expires_at: row.expiresAt,
      accepted_at: row.acceptedAt,
      declined_at: row.declinedAt,
      revoked_at: row.revokedAt,
      revision: row.revision,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    }));
}
