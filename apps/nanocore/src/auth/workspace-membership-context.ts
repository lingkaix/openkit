import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  WorkspaceInvitation,
  WorkspaceMember,
  WorkspaceRegistryStatus,
} from '@openkit/protocol/retained';
import { asc, eq } from 'drizzle-orm';
import { OperationError } from '../operation-error-core.js';
import type { WorkspaceDb } from '../storage/lifecycle-commit-p03.js';
import { workspaceInvitations, workspaceMembers } from '../storage/schema/workspace-membership.js';
import type { OpenKitAccessTokenRecord } from './access-token-store.js';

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
  readonly invitee_user_id: string | null;
  readonly inviter_user_id: string;
  readonly code_digest: string | null;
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

/** Keys and explicitly requested lists for one selected Workspace generation. */
export interface WorkspaceMembershipSelection {
  readonly memberUserIds?: readonly string[] | undefined;
  readonly inviteeUserId?: string | undefined;
  readonly invitationId?: string | undefined;
  readonly codeDigest?: string | undefined;
  readonly listMembers?: boolean | undefined;
  readonly listInvitations?: boolean | undefined;
}

/** Minimal serializable actor reference passed to the read worker for current authority facts. */
export interface WorkspaceAuthorityActorInput {
  readonly kind: 'local' | 'session' | 'token';
  readonly userId: string;
  readonly sessionId?: string | undefined;
  readonly tokenId?: string | undefined;
  readonly tokenScope?: string | undefined;
  readonly tokenWorkspaceIds?: readonly string[] | undefined;
  readonly adminTokenId?: string | undefined;
}

/** Core `workspace_registry` facts captured on the read worker in the same Core snapshot. */
export interface WorkspaceAuthorityRegistryFact {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly status: WorkspaceRegistryStatus;
  readonly lifecycleState: 'active' | 'archiving' | 'archived' | 'restoring' | 'deleted';
  readonly generation: number | null;
  readonly deleteAfter: 0 | 1;
  readonly revision: number;
}

/** Core canonical user and server-admin token facts captured on the read worker. */
export interface WorkspaceAuthorityUserFact {
  readonly active: boolean;
  readonly kind: string | null;
  readonly personalWorkspaceId?: string | null | undefined;
  readonly ownedServerAdminTokens?: readonly OpenKitAccessTokenRecord[] | undefined;
  readonly defaultServerAdminTokenId?: string | null | undefined;
  readonly defaultServerAdminTokenUnsupported?: boolean | undefined;
}

/** Single-decision Core authority facts read off Main alongside generation-pinned membership snapshots. */
export interface WorkspaceAuthorityCoreSnapshot {
  readonly dataRoot: string;
  readonly mode: 'none' | 'workspace' | 'all';
  readonly targetWorkspaceId?: string | undefined;
  readonly workspaces: Readonly<Record<string, WorkspaceAuthorityRegistryFact>>;
  readonly workspacesComplete: boolean;
  readonly activeWorkspaceIds?: readonly string[] | undefined;
  readonly actor?: WorkspaceAuthorityActorInput | undefined;
  readonly presentedSession?:
    | {
        readonly userId: string;
        readonly expiresAt: number;
      }
    | null
    | undefined;
  readonly users: Readonly<Record<string, WorkspaceAuthorityUserFact>>;
  readonly tokensById: Readonly<Record<string, OpenKitAccessTokenRecord>>;
  readonly queriedTokenIds?: readonly string[] | undefined;
}

/** Typed parameters for the off-Main `core.workspace-authority-read` snapshot query. */
export interface WorkspaceAuthorityWorkerQueryInput {
  readonly mode: 'workspace' | 'all';
  readonly selection: WorkspaceMembershipSelection;
  readonly targetWorkspaceId?: string | undefined;
  readonly afterWorkspaceId?: string | undefined;
  readonly actor?: WorkspaceAuthorityActorInput | undefined;
}

/** Typed result of one page of the off-Main `core.workspace-authority-read` snapshot query. */
export interface WorkspaceAuthorityWorkerQueryResult {
  readonly snapshots: readonly WorkspaceMembershipSnapshot[];
  readonly nextWorkspaceId?: string | undefined;
  readonly authority?: WorkspaceAuthorityCoreSnapshot | undefined;
}

/** Request-scoped Worker-fetched membership & Core authority snapshots bound via AsyncLocalStorage. */
export interface WorkspaceMembershipReadContext {
  readonly dataRoot: string;
  readonly selection: WorkspaceMembershipSelection | undefined;
  snapshots: ReadonlyMap<string, WorkspaceMembershipSnapshot> | undefined;
  authority: WorkspaceAuthorityCoreSnapshot | undefined;
}

/** Worker-side synchronous reader registered only in the Storage Worker or offline test-support. */
export interface WorkspaceMembershipSyncReader {
  readWorkspaceSnapshot(
    dataRoot: string,
    workspaceId: string,
    generation: number,
    selection?: WorkspaceMembershipSelection,
    dependencyFailure?: 'throw'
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
          readonly inviteeUserId: string | null;
          readonly codeDigest?: string | null | undefined;
          readonly expiresAt?: Date | undefined;
          readonly now: Date;
          readonly receipt?: WorkspaceMembershipReceiptInput;
        }
      | {
          readonly action: 'redeem';
          readonly workspaceId: string;
          readonly ownerUserId: string;
          readonly codeDigest: string;
          readonly callerUserId: string;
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
    | {
        readonly kind: 'created';
        readonly invitation: WorkspaceInvitation;
        readonly replayed?: boolean;
      }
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
      readonly recoveryReceipt?: WorkspaceMembershipReceiptInput;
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
let registeredReader: WorkspaceMembershipSyncReader | null = null;
let registeredWriter: WorkspaceMembershipSyncWriter | null = null;

/** Bind one Worker result to this decision. A failed recheck cannot fall back to earlier facts. */
export async function runWithWorkspaceMembershipContext<T>(
  dataRoot: string,
  targetWorkspaceId: string | undefined,
  load: () => Promise<
    | readonly WorkspaceMembershipSnapshot[]
    | {
        readonly snapshots: readonly WorkspaceMembershipSnapshot[];
        readonly authority?: WorkspaceAuthorityCoreSnapshot | undefined;
      }
  >,
  fn: () => Promise<T> | T,
  selection?: WorkspaceMembershipSelection
): Promise<T> {
  const parent = requestMembershipStorage.getStore();
  // Nested operations can share a Workspace but have different actors and row selections.
  const rechecking = selection && parent?.dataRoot === dataRoot && parent.selection === selection;
  if (rechecking && parent.snapshots) parent.snapshots = new Map();
  if (rechecking) parent.authority = undefined;
  const loaded = await load();
  const rawSnapshots = Array.isArray(loaded)
    ? loaded
    : (loaded as { readonly snapshots: readonly WorkspaceMembershipSnapshot[] }).snapshots;
  const authority = Array.isArray(loaded)
    ? undefined
    : (loaded as { readonly authority?: WorkspaceAuthorityCoreSnapshot | undefined }).authority;
  const snapshots = new Map<string, WorkspaceMembershipSnapshot>();
  for (const snapshot of rawSnapshots) {
    if (
      snapshot.dataRoot === dataRoot &&
      (!targetWorkspaceId || snapshot.workspaceId === targetWorkspaceId)
    )
      snapshots.set(snapshot.workspaceId, snapshot);
  }
  if (rechecking && parent.snapshots) parent.snapshots = snapshots;
  if (rechecking) parent.authority = authority;
  const context: WorkspaceMembershipReadContext = { dataRoot, selection, snapshots, authority };
  try {
    return await requestMembershipStorage.run(context, fn);
  } finally {
    context.snapshots = undefined;
    context.authority = undefined;
  }
}

/** Returns the active request-scoped Core authority snapshot for `dataRoot`, if one is bound. */
export function resolveWorkspaceAuthoritySnapshot(
  dataRoot: string
): WorkspaceAuthorityCoreSnapshot | undefined {
  const context = requestMembershipStorage.getStore();
  return context?.dataRoot === dataRoot ? context.authority : undefined;
}

/** Returns all Workspace membership snapshots loaded into the active request context for `dataRoot`. */
export function listLoadedWorkspaceMembershipSnapshots(
  dataRoot: string
): readonly WorkspaceMembershipSnapshot[] {
  const context = requestMembershipStorage.getStore();
  if (context?.dataRoot !== dataRoot || !context.snapshots) return [];
  return [...context.snapshots.values()];
}

/** Closes the registered Worker read handle on generation switch or mutation. */
export function invalidateWorkspaceMembershipSnapshot(
  dataRoot: string,
  workspaceId?: string
): void {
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

/** Refuses unmigrated direct Workspace-DB membership writes once the single registered path is active. */
export function requireWorkspaceMembershipWriter(): WorkspaceMembershipSyncWriter {
  if (!registeredWriter) {
    throw new OperationError(
      'workspace_membership_write_unavailable',
      'Workspace membership writes require registered storage operations.',
      503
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
  generation: number | null,
  selection?: WorkspaceMembershipSelection,
  dependencyFailure?: 'throw'
): WorkspaceMembershipSnapshot | null {
  if (generation === null || !Number.isSafeInteger(generation) || generation < 1) {
    return null;
  }
  const context = requestMembershipStorage.getStore();
  if (context?.dataRoot === dataRoot) {
    const fromRequest = context.snapshots?.get(workspaceId);
    return fromRequest?.generation === generation ? fromRequest : null;
  }
  return (
    registeredReader?.readWorkspaceSnapshot(
      dataRoot,
      workspaceId,
      generation,
      selection,
      dependencyFailure
    ) ?? null
  );
}

/** Resolves snapshots across all visible Workspaces using Worker-scanned context or Worker reader. */
export function resolveAllWorkspaceMembershipSnapshots(
  dataRoot: string,
  visibleWorkspaces: readonly { readonly workspaceId: string; readonly generation: number }[],
  selection?: WorkspaceMembershipSelection
): WorkspaceMembershipSnapshot[] {
  const results: WorkspaceMembershipSnapshot[] = [];
  for (const entry of visibleWorkspaces) {
    const snapshot = resolveWorkspaceMembershipSnapshot(
      dataRoot,
      entry.workspaceId,
      entry.generation,
      selection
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

export const workspaceMemberReadColumns = {
  workspace_id: workspaceMembers.workspaceId,
  user_id: workspaceMembers.userId,
  status: workspaceMembers.status,
  invitation_id: workspaceMembers.invitationId,
  joined_at: workspaceMembers.joinedAt,
  removed_at: workspaceMembers.removedAt,
  revision: workspaceMembers.revision,
  created_at: workspaceMembers.createdAt,
  updated_at: workspaceMembers.updatedAt,
};

export const workspaceInvitationReadColumns = {
  invitation_id: workspaceInvitations.invitationId,
  workspace_id: workspaceInvitations.workspaceId,
  invitee_user_id: workspaceInvitations.inviteeUserId,
  inviter_user_id: workspaceInvitations.inviterUserId,
  code_digest: workspaceInvitations.codeDigest,
  status: workspaceInvitations.status,
  expires_at: workspaceInvitations.expiresAt,
  accepted_at: workspaceInvitations.acceptedAt,
  declined_at: workspaceInvitations.declinedAt,
  revoked_at: workspaceInvitations.revokedAt,
  revision: workspaceInvitations.revision,
  created_at: workspaceInvitations.createdAt,
  updated_at: workspaceInvitations.updatedAt,
};

/** Reads durable Workspace DB membership rows for W8 deletion closure via Drizzle (Identity owner). */
export function listWorkspaceDeletionMembershipClosureRows(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): WorkspaceMemberRowData[] {
  return workspaceDb.db
    .select(workspaceMemberReadColumns)
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(workspaceMembers.userId))
    .all();
}

/** Reads durable Workspace DB invitation rows for W8 deletion closure via Drizzle (Identity owner). */
export function listWorkspaceDeletionInvitationClosureRows(
  workspaceDb: WorkspaceDb,
  workspaceId: string
): WorkspaceInvitationRowData[] {
  return workspaceDb.db
    .select(workspaceInvitationReadColumns)
    .from(workspaceInvitations)
    .where(eq(workspaceInvitations.workspaceId, workspaceId))
    .orderBy(asc(workspaceInvitations.invitationId))
    .all();
}
