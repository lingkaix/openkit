import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import {
  allocateEntityId,
  compareCodeUnits,
  isEntityId,
  verifyObjectFactGate,
} from '@openkit/protocol';
import type {
  WorkspaceInvitation,
  WorkspaceMember,
  WorkspaceRegistryStatus,
} from '@openkit/protocol/retained';
import type Database from 'better-sqlite3';
import { and, asc, desc, eq, gt, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import {
  type CoreDb,
  openWorkspaceGenerationSqliteForWorker,
  tryBorrowWorkspaceGenerationSqliteOnMain,
} from '../storage/db.js';
import { session, users } from '../storage/schema/better-auth/index.js';
import {
  workspaceInvitations,
  workspaceMembers,
  workspaceRegistry,
} from '../storage/schema/workspace-membership.js';
import {
  getOpenKitAccessTokenRecord,
  listOwnedServerAdminTokenRecords,
  type OpenKitAccessTokenRecord,
  readDefaultServerAdminTokenId,
} from './access-token-store.js';
import {
  getOpenKitAccessTokenRecordInTx,
  listOwnedServerAdminTokenRecordsInTx,
  readDefaultServerAdminTokenIdInTx,
} from './identity-tx.js';
import {
  invalidateWorkspaceMembershipSnapshot,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  registerWorkspaceMembershipReader,
  registerWorkspaceMembershipWriter,
  type WorkspaceAuthorityActorInput,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceAuthorityRegistryFact,
  type WorkspaceAuthorityUserFact,
  type WorkspaceAuthorityWorkerQueryInput,
  type WorkspaceAuthorityWorkerQueryResult,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
  type WorkspaceMembershipSelection,
  type WorkspaceMembershipSnapshot,
  workspaceInvitationReadColumns,
  workspaceMemberReadColumns,
} from './workspace-membership-context.js';

const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const sharingReceiptCommands = [
  'workspace.invitation.create',
  'workspace.invitation.accept',
  'workspace.invitation.decline',
  'workspace.invitation.revoke',
  'workspace.invitation.redeem',
  'workspace.member.remove',
  'workspace.leave',
  'workspace.access.recover',
];

interface CachedWorkspaceReader {
  readonly generation: number;
  readonly path: string;
  readonly identity: string;
  readonly sqlite: Database.Database;
}

const workerReadHandles = new Map<string, CachedWorkspaceReader>();
const maxMembershipReaders = 32;
const maxMembershipListRows = 256;
const membershipWorkspaceBatchSize = 32;
class WorkspaceMembershipListLimit extends Error {}

function readerKey(dataRoot: string, workspaceId: string): string {
  return `${dataRoot}\0${workspaceId}`;
}

function generationDbPath(dataRoot: string, workspaceId: string, generation: number): string {
  return join(
    dataRoot,
    'workspaces',
    workspaceId,
    'db',
    `ws_${workspaceId}.gen_${generation}.sqlite`
  );
}

/** Closes one or all cached Worker-thread read-only Workspace membership handles. */
export function closeWorkspaceMembershipReaderHandle(dataRoot: string, workspaceId?: string): void {
  if (workspaceId !== undefined) {
    const key = readerKey(dataRoot, workspaceId);
    const existing = workerReadHandles.get(key);
    if (existing) {
      if (existing.sqlite.open) existing.sqlite.close();
      workerReadHandles.delete(key);
    }
    return;
  }
  const prefix = `${dataRoot}\0`;
  for (const [key, entry] of workerReadHandles) {
    if (!key.startsWith(prefix)) continue;
    if (entry.sqlite.open) entry.sqlite.close();
    workerReadHandles.delete(key);
  }
}

function getOrOpenWorkerReadHandle(
  dataRoot: string,
  workspaceId: string,
  generation: number
): Database.Database | null {
  const path = generationDbPath(dataRoot, workspaceId, generation);
  const key = readerKey(dataRoot, workspaceId);
  const cached = workerReadHandles.get(key);
  const file = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  const identity = file?.isFile() ? `${file.dev}:${file.ino}` : undefined;
  if (cached) {
    if (
      cached.generation === generation &&
      cached.identity === identity &&
      cached.path === path &&
      cached.sqlite.open
    ) {
      workerReadHandles.delete(key);
      workerReadHandles.set(key, cached);
      return cached.sqlite;
    }
    if (cached.sqlite.open) cached.sqlite.close();
    workerReadHandles.delete(key);
  }
  if (!identity) return null;
  let sqlite: Database.Database;
  try {
    sqlite = openWorkspaceGenerationSqliteForWorker(path, { readonly: true, busyTimeoutMs: 5 });
  } catch {
    return null;
  }
  if (workerReadHandles.size >= maxMembershipReaders) {
    const oldest = workerReadHandles.entries().next().value;
    if (oldest) {
      oldest[1].sqlite.close();
      workerReadHandles.delete(oldest[0]);
    }
  }
  workerReadHandles.set(key, { generation, path, identity, sqlite });
  return sqlite;
}

/** Reads durable membership rows from an already open Workspace DB handle (closure/backup/Worker). */
export function readWorkspaceMembershipRowsFromSqlite(
  wsSqlite: Database.Database,
  workspaceId: string
): WorkspaceMemberRowData[] {
  return wsSqlite
    .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY user_id')
    .all(workspaceId) as WorkspaceMemberRowData[];
}

/** Reads durable invitation rows from an already open Workspace DB handle (closure/Worker). */
export function readWorkspaceInvitationRowsFromSqlite(
  wsSqlite: Database.Database,
  workspaceId: string
): WorkspaceInvitationRowData[] {
  return wsSqlite
    .prepare(
      'SELECT * FROM workspace_invitations WHERE workspace_id = ? ORDER BY created_at DESC, invitation_id DESC'
    )
    .all(workspaceId) as WorkspaceInvitationRowData[];
}

/** Reads active member user ids from an open Workspace DB handle (backup/MOVE manifest). */
export function listActiveWorkspaceMemberIdsFromSqlite(
  wsSqlite: Database.Database,
  workspaceId: string
): string[] {
  return wsSqlite
    .prepare(
      "SELECT user_id FROM workspace_members WHERE workspace_id = ? AND status = 'active' ORDER BY user_id"
    )
    .pluck()
    .all(workspaceId) as string[];
}

/** Reads one Workspace generation's authoritative membership & invitation snapshot on the Worker thread. */
export function readWorkspaceMembershipSnapshotInWorker(
  dataRoot: string,
  workspaceId: string,
  generation: number,
  selection?: WorkspaceMembershipSelection,
  dependencyFailure?: 'throw'
): WorkspaceMembershipSnapshot | null {
  let borrowedMain = false;
  try {
    let sqlite: Database.Database | null = null;
    if (isMainThread) {
      sqlite = tryBorrowWorkspaceGenerationSqliteOnMain(
        generationDbPath(dataRoot, workspaceId, generation),
        workspaceId
      );
      borrowedMain = sqlite !== null;
    }
    sqlite ??= getOrOpenWorkerReadHandle(dataRoot, workspaceId, generation);
    if (!sqlite) return null;
    const invitations =
      selection === undefined
        ? readWorkspaceInvitationRowsFromSqlite(sqlite, workspaceId)
        : readSelectedInvitationRows(sqlite, workspaceId, selection);
    // Accept and redeem recheck the selected invitation's current inviter authority.
    const inviterUserId = selection?.invitationId
      ? invitations.find((row) => row.invitation_id === selection.invitationId)?.inviter_user_id
      : selection?.codeDigest
        ? invitations.find((row) => row.code_digest === selection.codeDigest)?.inviter_user_id
        : undefined;
    const members =
      selection === undefined
        ? readWorkspaceMembershipRowsFromSqlite(sqlite, workspaceId)
        : readSelectedMemberRows(
            sqlite,
            workspaceId,
            inviterUserId
              ? { ...selection, memberUserIds: [...(selection.memberUserIds ?? []), inviterUserId] }
              : selection
          );
    const snapshot: WorkspaceMembershipSnapshot = {
      dataRoot,
      workspaceId,
      generation,
      members,
      invitations,
    };
    return snapshot;
  } catch (error) {
    if (!borrowedMain && selection === undefined)
      closeWorkspaceMembershipReaderHandle(dataRoot, workspaceId);
    if (error instanceof WorkspaceMembershipListLimit) throw error;
    if (dependencyFailure === 'throw') {
      throw new Error(`Workspace membership authority is unavailable for ${workspaceId}.`, {
        cause: error,
      });
    }
    return null;
  } finally {
    // A keyed query returns copied facts. Its reader must not hold the WAL open past the writer.
    if (!borrowedMain && selection !== undefined)
      closeWorkspaceMembershipReaderHandle(dataRoot, workspaceId);
  }
}

function readSelectedMemberRows(
  sqlite: Database.Database,
  workspaceId: string,
  selection: WorkspaceMembershipSelection
): WorkspaceMemberRowData[] {
  const userIds = selection.memberUserIds ?? [];
  if (!selection.listMembers && !userIds.length) return [];
  const rows = drizzle(sqlite)
    .select(workspaceMemberReadColumns)
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        selection.listMembers ? undefined : inArray(workspaceMembers.userId, userIds)
      )
    )
    .orderBy(asc(workspaceMembers.userId))
    .limit(maxMembershipListRows + 1)
    .all();
  if (rows.length > maxMembershipListRows)
    throw new WorkspaceMembershipListLimit('Workspace member list exceeds its limit.');
  return rows;
}

function readSelectedInvitationRows(
  sqlite: Database.Database,
  workspaceId: string,
  selection: WorkspaceMembershipSelection
): WorkspaceInvitationRowData[] {
  const { inviteeUserId, invitationId, codeDigest, listInvitations } = selection;
  if (!listInvitations && !inviteeUserId && !invitationId && !codeDigest) return [];
  const matches = listInvitations
    ? undefined
    : or(
        inviteeUserId ? eq(workspaceInvitations.inviteeUserId, inviteeUserId) : undefined,
        invitationId ? eq(workspaceInvitations.invitationId, invitationId) : undefined,
        codeDigest ? eq(workspaceInvitations.codeDigest, codeDigest) : undefined
      );
  const rows = drizzle(sqlite)
    .select(workspaceInvitationReadColumns)
    .from(workspaceInvitations)
    .where(and(eq(workspaceInvitations.workspaceId, workspaceId), matches))
    .orderBy(desc(workspaceInvitations.createdAt), desc(workspaceInvitations.invitationId))
    .limit(maxMembershipListRows + 1)
    .all();
  if (rows.length > maxMembershipListRows)
    throw new WorkspaceMembershipListLimit('Workspace invitation list exceeds its limit.');
  return rows;
}

/** Scans all visible Workspace generations on the Worker thread in one bounded pass. */
export function scanWorkspaceMembershipsInWorker(
  coreSqlite: Database.Database,
  dataRoot: string,
  selection: WorkspaceMembershipSelection,
  afterWorkspaceId?: string
): { snapshots: WorkspaceMembershipSnapshot[]; nextWorkspaceId?: string } {
  const rows = drizzle(coreSqlite)
    .select({
      workspaceId: workspaceRegistry.workspaceId,
      generation: workspaceRegistry.activeDbGeneration,
      ownerId: workspaceRegistry.ownerUserId,
    })
    .from(workspaceRegistry)
    .where(
      and(
        eq(workspaceRegistry.status, 'active'),
        inArray(workspaceRegistry.lifecycleState, ['active', 'archiving', 'archived']),
        isNotNull(workspaceRegistry.activeDbGeneration),
        gt(workspaceRegistry.workspaceId, afterWorkspaceId ?? '')
      )
    )
    .orderBy(asc(workspaceRegistry.workspaceId))
    .limit(membershipWorkspaceBatchSize)
    .all();
  const snapshots: WorkspaceMembershipSnapshot[] = [];
  for (const row of rows) {
    if (row.generation === null) continue;
    const snap = readWorkspaceMembershipSnapshotInWorker(
      dataRoot,
      row.workspaceId,
      row.generation,
      {
        ...selection,
        memberUserIds: [...(selection.memberUserIds ?? []), row.ownerId],
      }
    );
    if (
      snap &&
      (snap.invitations.length > 0 ||
        selection.listMembers ||
        snap.members.some((member) => selection.memberUserIds?.includes(member.user_id)))
    )
      snapshots.push(snap);
  }
  const nextWorkspaceId =
    rows.length === membershipWorkspaceBatchSize ? rows.at(-1)?.workspaceId : undefined;
  return { snapshots, ...(nextWorkspaceId && { nextWorkspaceId }) };
}

const maxAuthorityWorkspaceRows = 4096;

interface WorkspaceRegistryAuthorityRow {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly status: WorkspaceRegistryStatus;
  readonly lifecycleState: 'active' | 'archiving' | 'archived' | 'restoring' | 'deleted';
  readonly activeDbGeneration: number | null;
  readonly deleteAfter: boolean;
  readonly revision: number;
}

const workspaceRegistryAuthorityColumns = {
  workspaceId: workspaceRegistry.workspaceId,
  ownerUserId: workspaceRegistry.ownerUserId,
  status: workspaceRegistry.status,
  lifecycleState: workspaceRegistry.lifecycleState,
  activeDbGeneration: workspaceRegistry.activeDbGeneration,
  deleteAfter: workspaceRegistry.deleteAfter,
  revision: workspaceRegistry.revision,
};

function toRegistryAuthorityFact(
  row: WorkspaceRegistryAuthorityRow
): WorkspaceAuthorityRegistryFact {
  return {
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    status: row.status,
    lifecycleState: row.lifecycleState,
    generation: row.activeDbGeneration,
    deleteAfter: row.deleteAfter ? 1 : 0,
    revision: row.revision,
  };
}

function collectCoreUserFact(
  coreDb: CoreDb,
  userMap: Record<string, WorkspaceAuthorityUserFact>,
  userId: string,
  includeAdminTokens: boolean,
  tokensById: Record<string, OpenKitAccessTokenRecord>,
  collectTokenLineage: (token: OpenKitAccessTokenRecord) => void
): void {
  const existing = userMap[userId];
  let active: boolean;
  let kind: string | null;
  let personalWorkspaceId: string | null;
  if (existing) {
    active = existing.active;
    kind = existing.kind;
    personalWorkspaceId = existing.personalWorkspaceId ?? null;
  } else if (!isEntityId('usr', userId)) {
    active = false;
    kind = null;
    personalWorkspaceId = null;
  } else {
    const row = coreDb.db
      .select({
        status: users.status,
        kind: users.kind,
        personalWorkspaceId: users.personalWorkspaceId,
      })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    active = row?.status === 'active';
    kind = row?.kind ?? null;
    personalWorkspaceId = row?.personalWorkspaceId ?? null;
  }
  if (
    !includeAdminTokens ||
    existing?.ownedServerAdminTokens !== undefined ||
    existing?.defaultServerAdminTokenUnsupported
  ) {
    if (!existing) userMap[userId] = { active, kind, personalWorkspaceId };
    return;
  }
  const ownedServerAdminTokens = active ? listOwnedServerAdminTokenRecords(coreDb, userId) : [];
  let defaultServerAdminTokenId: string | null = null;
  let defaultServerAdminTokenUnsupported = false;
  if (active && ownedServerAdminTokens.length > 0) {
    try {
      defaultServerAdminTokenId = readDefaultServerAdminTokenId(coreDb, userId);
    } catch {
      defaultServerAdminTokenUnsupported = true;
    }
  }
  userMap[userId] = {
    active,
    kind,
    personalWorkspaceId,
    ownedServerAdminTokens,
    defaultServerAdminTokenId,
    ...(defaultServerAdminTokenUnsupported ? { defaultServerAdminTokenUnsupported: true } : {}),
  };
  for (const token of ownedServerAdminTokens) {
    tokensById[token.tokenId] = token;
    collectTokenLineage(token);
  }
}

function readActorCoreAuthorityFacts(
  coreDb: CoreDb,
  actor: WorkspaceAuthorityActorInput
): {
  readonly presentedSession?: { readonly userId: string; readonly expiresAt: number } | null;
  readonly users: Record<string, WorkspaceAuthorityUserFact>;
  readonly tokensById: Record<string, OpenKitAccessTokenRecord>;
} {
  const userMap: Record<string, WorkspaceAuthorityUserFact> = {};
  const tokensById: Record<string, OpenKitAccessTokenRecord> = {};
  const walkedTokens = new Set<string>();

  const collectTokenLineage = (start: OpenKitAccessTokenRecord): void => {
    const loadToken = (tokenId: string): OpenKitAccessTokenRecord | null => {
      if (Object.hasOwn(tokensById, tokenId)) return tokensById[tokenId]!;
      const loaded = getOpenKitAccessTokenRecord(coreDb, tokenId);
      if (loaded) tokensById[tokenId] = loaded;
      return loaded;
    };
    if (start.principalRef && !start.principalRef.delegation) {
      loadToken(start.principalRef.id);
    }
    let current: OpenKitAccessTokenRecord | null = start;
    let delegatedOwner: string | null = null;
    for (let depth = 0; depth < 64 && current; depth += 1) {
      if (walkedTokens.has(current.tokenId)) break;
      walkedTokens.add(current.tokenId);
      collectCoreUserFact(
        coreDb,
        userMap,
        current.ownerUserId,
        false,
        tokensById,
        collectTokenLineage
      );
      if (current.principalRef?.delegation === 'operations') {
        delegatedOwner = current.ownerUserId;
      }
      const issuer = current.issuerRef;
      if (!issuer) {
        if (delegatedOwner) {
          collectCoreUserFact(
            coreDb,
            userMap,
            delegatedOwner,
            true,
            tokensById,
            collectTokenLineage
          );
        }
        break;
      }
      if (issuer.kind === 'user') {
        collectCoreUserFact(coreDb, userMap, issuer.id, true, tokensById, collectTokenLineage);
        break;
      }
      current = loadToken(issuer.id);
    }
  };

  collectCoreUserFact(
    coreDb,
    userMap,
    actor.userId,
    actor.kind === 'session' && Boolean(actor.adminTokenId),
    tokensById,
    collectTokenLineage
  );

  let presentedSession: { readonly userId: string; readonly expiresAt: number } | null | undefined;
  if (actor.kind === 'session' && actor.sessionId) {
    const row = coreDb.db
      .select({ userId: session.userId, expiresAt: session.expiresAt })
      .from(session)
      .where(eq(session.id, actor.sessionId))
      .get();
    presentedSession = row ? { userId: row.userId, expiresAt: row.expiresAt.getTime() } : null;
  }

  if (actor.kind === 'token' && actor.tokenId) {
    const token = getOpenKitAccessTokenRecord(coreDb, actor.tokenId);
    if (token) {
      tokensById[token.tokenId] = token;
      collectTokenLineage(token);
    }
  }

  return {
    ...(presentedSession !== undefined ? { presentedSession } : {}),
    users: userMap,
    tokensById,
  };
}

/**
 * Reads generation-pinned Workspace membership snapshots AND same-snapshot Core authority facts
 * on the dedicated read worker thread (`core.workspace-authority-read`, MT-03).
 */
export function readWorkspaceAuthorityInWorker(
  coreDb: CoreDb,
  input: WorkspaceAuthorityWorkerQueryInput
): WorkspaceAuthorityWorkerQueryResult {
  if (input.mode === 'workspace' && !input.targetWorkspaceId) {
    throw new Error('Workspace membership query requires targetWorkspaceId.');
  }
  const workspaces: Record<string, WorkspaceAuthorityRegistryFact> = {};
  let workspacesComplete = false;
  let activeWorkspaceIds: string[] | undefined;
  let snapshots: WorkspaceMembershipSnapshot[];
  let nextWorkspaceId: string | undefined;

  if (input.mode === 'workspace' && input.targetWorkspaceId) {
    const row = coreDb.db
      .select(workspaceRegistryAuthorityColumns)
      .from(workspaceRegistry)
      .where(eq(workspaceRegistry.workspaceId, input.targetWorkspaceId))
      .get();
    workspacesComplete = true;
    if (row) {
      workspaces[row.workspaceId] = toRegistryAuthorityFact(row);
    }
    const snapshot =
      row &&
      row.status === 'active' &&
      (row.lifecycleState === 'active' ||
        row.lifecycleState === 'archiving' ||
        row.lifecycleState === 'archived') &&
      row.activeDbGeneration !== null
        ? readWorkspaceMembershipSnapshotInWorker(
            coreDb.dataRoot,
            input.targetWorkspaceId,
            row.activeDbGeneration,
            {
              ...input.selection,
              memberUserIds: [...(input.selection.memberUserIds ?? []), row.ownerUserId],
            }
          )
        : null;
    snapshots = snapshot ? [snapshot] : [];
  } else {
    const page = scanWorkspaceMembershipsInWorker(
      coreDb.sqlite,
      coreDb.dataRoot,
      input.selection,
      input.afterWorkspaceId
    );
    snapshots = page.snapshots;
    nextWorkspaceId = page.nextWorkspaceId;
    if (!input.afterWorkspaceId) {
      const rows = coreDb.db
        .select(workspaceRegistryAuthorityColumns)
        .from(workspaceRegistry)
        .where(
          and(
            eq(workspaceRegistry.status, 'active'),
            ne(workspaceRegistry.lifecycleState, 'deleted')
          )
        )
        .orderBy(asc(workspaceRegistry.workspaceId))
        .limit(maxAuthorityWorkspaceRows + 1)
        .all();
      if (rows.length <= maxAuthorityWorkspaceRows) {
        workspacesComplete = true;
        activeWorkspaceIds = [];
        for (const row of rows) {
          workspaces[row.workspaceId] = toRegistryAuthorityFact(row);
          activeWorkspaceIds.push(row.workspaceId);
        }
      }
    }
  }

  let authority: WorkspaceAuthorityCoreSnapshot | undefined;
  if (!input.afterWorkspaceId) {
    const actorFacts = input.actor
      ? readActorCoreAuthorityFacts(coreDb, input.actor)
      : { users: {}, tokensById: {} };
    authority = {
      dataRoot: coreDb.dataRoot,
      mode: input.mode,
      ...(input.targetWorkspaceId ? { targetWorkspaceId: input.targetWorkspaceId } : {}),
      workspaces,
      workspacesComplete,
      ...(activeWorkspaceIds !== undefined ? { activeWorkspaceIds } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(actorFacts.presentedSession !== undefined
        ? { presentedSession: actorFacts.presentedSession }
        : {}),
      users: actorFacts.users,
      tokensById: actorFacts.tokensById,
    };
  }

  return {
    snapshots,
    ...(nextWorkspaceId ? { nextWorkspaceId } : {}),
    ...(authority ? { authority } : {}),
  };
}

/** Opens the exact selected Workspace generation for one atomic FULL Identity write transaction. */
export function withWorkspaceMembershipWriteTransaction<T>(
  dataRoot: string,
  workspaceId: string,
  generation: number,
  fn: (wsSqlite: Database.Database) => T
): T {
  const path = generationDbPath(dataRoot, workspaceId, generation);
  if (!existsSync(path)) {
    throw new Error('Workspace database generation is unavailable for membership write.');
  }
  const sqlite = openWorkspaceGenerationSqliteForWorker(path, {
    readonly: false,
    busyTimeoutMs: 5000,
  });
  try {
    // Reserve the writer before reading receipts so a schedule scan cannot block the upgrade.
    const result = sqlite.transaction(() => fn(sqlite)).immediate();
    invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
    return result;
  } finally {
    sqlite.close();
  }
}

export interface WorkspaceReceiptCommitInput {
  readonly key: string;
  readonly command: string;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly responseJson?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface StoredWorkspaceReceiptRow {
  readonly request_key: string;
  readonly command_name: string;
  readonly request_id: string;
  readonly scope_json: string;
  readonly input_hash: string;
  readonly response_kind: string;
  readonly response_id: string | null;
  readonly response_json: string | null;
  readonly created_at: string;
  readonly expires_at: string | null;
}

function readWorkspaceCommandReceiptInDb(
  wsSqlite: Database.Database,
  key: string
): StoredWorkspaceReceiptRow | null {
  const row = wsSqlite
    .prepare(
      `SELECT request_key, command_name, request_id, scope_json, input_hash,
              response_kind, response_id, response_json, created_at, expires_at
       FROM idempotency_requests
       WHERE request_key = ?`
    )
    .get(key) as StoredWorkspaceReceiptRow | undefined;
  return row ?? null;
}

/** Reads one non-expired Workspace-owned idempotency receipt from the selected generation on Worker. */
export function readWorkspaceCommandReceiptInWorker(
  dataRoot: string,
  workspaceId: string,
  generation: number,
  key: string,
  referenceTime: string
): StoredWorkspaceReceiptRow | null {
  const sqlite = getOrOpenWorkerReadHandle(dataRoot, workspaceId, generation);
  if (!sqlite) return null;
  try {
    const row = readWorkspaceCommandReceiptInDb(sqlite, key);
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= referenceTime) return null;
    return row;
  } catch {
    closeWorkspaceMembershipReaderHandle(dataRoot, workspaceId);
    return null;
  }
}

function recordWorkspaceCommandReceiptInDb(
  wsSqlite: Database.Database,
  receipt: WorkspaceReceiptCommitInput
): void {
  wsSqlite
    .prepare(
      `INSERT OR IGNORE INTO idempotency_requests (
        request_key, command_name, request_id, scope_json, input_hash,
        response_kind, response_id, response_json, created_at, expires_at, schema_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      receipt.key,
      receipt.command,
      receipt.requestId,
      receipt.scopeJson,
      receipt.inputHash,
      receipt.responseKind,
      receipt.responseId,
      receipt.responseJson ?? null,
      receipt.createdAt,
      receipt.expiresAt
    );
}

function revokePendingWorkspaceInvitation(
  sqlite: Database.Database,
  workspaceId: string,
  inviteeUserId: string,
  now: Date
): void {
  const pending = drizzle(sqlite)
    .select({
      invitationId: workspaceInvitations.invitationId,
      revision: workspaceInvitations.revision,
    })
    .from(workspaceInvitations)
    .where(
      and(
        eq(workspaceInvitations.workspaceId, workspaceId),
        eq(workspaceInvitations.inviteeUserId, inviteeUserId),
        eq(workspaceInvitations.status, 'pending')
      )
    )
    .get();
  if (!pending) return;

  const result = writeWorkspaceInvitationInWorkspaceDb(sqlite, {
    action: 'revoke',
    workspaceId,
    invitationId: pending.invitationId,
    expectedRevision: pending.revision,
    now,
    // An expired invitation still occupies the unique pending slot.
    allowExpired: true,
  });
  if (result.kind !== 'revoked') {
    throw new Error('Could not revoke the current pending Workspace invitation.');
  }
}

/**
 * Identity P04 Writer 2 (Member): admits a fresh member or re-admits a removed tombstone
 * inside the caller's Workspace DB transaction with real state/revision gate verification.
 */
export function admitWorkspaceMemberInWorkspaceDb(
  wsSqlite: Database.Database,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly ownerUserId: string;
    readonly invitationId: string | null;
    readonly nowIso: string;
    readonly allowRejoin: boolean;
    readonly revokePendingInvites?: boolean;
  }
): { readonly member: WorkspaceMember; readonly changed: boolean } {
  if (!wsSqlite.inTransaction) {
    throw new Error('Workspace membership admission requires a Workspace DB transaction.');
  }
  const existing = wsSqlite
    .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(input.workspaceId, input.userId) as WorkspaceMemberRowData | undefined;

  if (input.revokePendingInvites) {
    revokePendingWorkspaceInvitation(
      wsSqlite,
      input.workspaceId,
      input.userId,
      new Date(input.nowIso)
    );
  }

  if (!existing) {
    verifyObjectFactGate({
      ownerModule: 'Identity',
      object: 'Membership',
      originalKey: `${input.workspaceId}:${input.userId}`,
      versionEvidence: { kind: 'initial', existingRowPresent: false },
      liveAuthority: true,
    });
    wsSqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id,
          joined_at, removed_at, revision, created_at, updated_at
        ) VALUES (?, ?, 'active', ?, ?, NULL, 1, ?, ?)`
      )
      .run(
        input.workspaceId,
        input.userId,
        input.invitationId,
        input.nowIso,
        input.nowIso,
        input.nowIso
      );
  } else if (existing.status === 'removed') {
    if (!input.allowRejoin) {
      throw new Error('Workspace owner membership has been removed.');
    }
    verifyObjectFactGate({
      ownerModule: 'Identity',
      object: 'Membership',
      originalKey: `${input.workspaceId}:${input.userId}`,
      versionEvidence: {
        kind: 'revision',
        expected: existing.revision,
        actual: existing.revision,
      },
      liveAuthority: true,
    });
    const updated = wsSqlite
      .prepare(
        `UPDATE workspace_members
         SET status = 'active',
             invitation_id = ?,
             removed_at = NULL,
             revision = revision + 1,
             updated_at = ?
         WHERE workspace_id = ? AND user_id = ? AND status = 'removed' AND revision = ?`
      )
      .run(input.invitationId, input.nowIso, input.workspaceId, input.userId, existing.revision);
    if (updated.changes !== 1) {
      throw new Error('Workspace membership re-admission conflicted.');
    }
  } else {
    return {
      member: projectWorkspaceMemberRow(existing, input.ownerUserId),
      changed: false,
    };
  }

  const saved = wsSqlite
    .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(input.workspaceId, input.userId) as WorkspaceMemberRowData | undefined;
  if (!saved) {
    throw new Error('Admitted Workspace membership row is missing.');
  }
  return { member: projectWorkspaceMemberRow(saved, input.ownerUserId), changed: true };
}

export type WorkspaceInvitationWriteResult =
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

function classifyInvitationFailureInDb(
  row: WorkspaceInvitationRowData | undefined,
  expectedRevision: number,
  now: Date
): WorkspaceInvitationWriteResult {
  if (!row) return { kind: 'denied' };
  const invitation = projectWorkspaceInvitationRow(row, now);
  if (invitation.effectiveStatus !== 'pending') {
    return { kind: 'invitation_not_pending', invitation };
  }
  if (invitation.revision !== expectedRevision) {
    return { kind: 'revision_conflict', invitation };
  }
  return { kind: 'denied' };
}

/**
 * Identity P04 Writer 1 (Invite): handles create (atomic revoke-old + insert), accept
 * (atomic invite + member + receipt), decline, and revoke inside one Workspace DB transaction.
 */
export function writeWorkspaceInvitationInWorkspaceDb(
  wsSqlite: Database.Database,
  input:
    | {
        readonly action: 'create';
        readonly workspaceId: string;
        readonly inviterUserId: string;
        readonly inviteeUserId: string | null;
        readonly codeDigest?: string | null | undefined;
        readonly expiresAt?: Date | undefined;
        readonly now: Date;
        readonly receipt?: Omit<WorkspaceReceiptCommitInput, 'responseId'>;
      }
    | {
        readonly action: 'redeem';
        readonly workspaceId: string;
        readonly ownerUserId: string;
        readonly codeDigest: string;
        readonly callerUserId: string;
        readonly now: Date;
        readonly receipt?: Omit<WorkspaceReceiptCommitInput, 'responseId'>;
      }
    | {
        readonly action: 'accept';
        readonly workspaceId: string;
        readonly ownerUserId: string;
        readonly invitationId: string;
        readonly inviteeUserId: string;
        readonly expectedRevision: number;
        readonly now: Date;
        readonly receipt?: Omit<WorkspaceReceiptCommitInput, 'responseId'>;
      }
    | {
        readonly action: 'decline';
        readonly workspaceId: string;
        readonly invitationId: string;
        readonly inviteeUserId: string;
        readonly expectedRevision: number;
        readonly now: Date;
        readonly receipt?: Omit<WorkspaceReceiptCommitInput, 'responseId'>;
      }
    | {
        readonly action: 'revoke';
        readonly workspaceId: string;
        readonly invitationId: string;
        readonly expectedRevision: number;
        readonly now: Date;
        readonly allowExpired?: boolean;
        readonly receipt?: Omit<WorkspaceReceiptCommitInput, 'responseId'>;
      }
): WorkspaceInvitationWriteResult {
  if (!wsSqlite.inTransaction) {
    throw new Error('Workspace invitation mutation requires a Workspace DB transaction.');
  }
  const nowIso = input.now.toISOString();

  if (input.receipt) {
    const priorReceipt = readWorkspaceCommandReceiptInDb(wsSqlite, input.receipt.key);
    if (priorReceipt) {
      if (
        priorReceipt.input_hash !== input.receipt.inputHash ||
        priorReceipt.command_name !== input.receipt.command ||
        priorReceipt.scope_json !== input.receipt.scopeJson ||
        !priorReceipt.response_id
      ) {
        throw new Error('Workspace command receipt conflicts with an existing original key.');
      }
      const replayedInv = wsSqlite
        .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
        .get(priorReceipt.response_id) as WorkspaceInvitationRowData | undefined;
      if (!replayedInv) {
        throw new Error('Workspace invitation receipt points to a missing invitation.');
      }
      const projectedInv = projectWorkspaceInvitationRow(replayedInv, input.now);
      if (input.action === 'create') {
        return { kind: 'created', invitation: projectedInv, replayed: true };
      }
      if (input.action === 'accept' || input.action === 'redeem') {
        const memberUserId = input.action === 'accept' ? input.inviteeUserId : input.callerUserId;
        const replayedMember = wsSqlite
          .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
          .get(input.workspaceId, memberUserId) as WorkspaceMemberRowData | undefined;
        if (!replayedMember) {
          throw new Error('Workspace accept receipt points to a missing member.');
        }
        return {
          kind: 'accepted',
          invitation: projectedInv,
          member: projectWorkspaceMemberRow(replayedMember, input.ownerUserId),
        };
      }
      if (input.action === 'decline') {
        return { kind: 'declined', invitation: projectedInv };
      }
      return { kind: 'revoked', invitation: projectedInv };
    }
  }

  if (input.action === 'create') {
    if (input.inviteeUserId !== null) {
      const existingMember = wsSqlite
        .prepare('SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .get(input.workspaceId, input.inviteeUserId) as { status: string } | undefined;
      if (existingMember?.status === 'active') {
        return { kind: 'denied' };
      }
      revokePendingWorkspaceInvitation(wsSqlite, input.workspaceId, input.inviteeUserId, input.now);
    }
    const maxExpiresAtMs = input.now.getTime() + INVITATION_LIFETIME_MS;
    const resolvedExpiresAtMs = input.expiresAt ? input.expiresAt.getTime() : maxExpiresAtMs;
    if (
      !Number.isFinite(resolvedExpiresAtMs) ||
      resolvedExpiresAtMs <= input.now.getTime() ||
      resolvedExpiresAtMs > maxExpiresAtMs
    ) {
      return { kind: 'denied' };
    }
    const invitationId = allocateEntityId('inv');
    verifyObjectFactGate({
      ownerModule: 'Identity',
      object: 'Membership',
      originalKey: `${input.workspaceId}:${invitationId}`,
      versionEvidence: { kind: 'initial', existingRowPresent: false },
      liveAuthority: true,
    });
    const expiresAt = new Date(resolvedExpiresAtMs).toISOString();
    wsSqlite
      .prepare(
        `INSERT INTO workspace_invitations (
          invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest, status,
          expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, 1, ?, ?)`
      )
      .run(
        invitationId,
        input.workspaceId,
        input.inviteeUserId,
        input.inviterUserId,
        input.codeDigest ?? null,
        expiresAt,
        nowIso,
        nowIso
      );
    if (input.receipt) {
      recordWorkspaceCommandReceiptInDb(wsSqlite, { ...input.receipt, responseId: invitationId });
    }
    const row = wsSqlite
      .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
      .get(invitationId) as WorkspaceInvitationRowData;
    return { kind: 'created', invitation: projectWorkspaceInvitationRow(row, input.now) };
  }

  if (input.action === 'redeem') {
    const existing = wsSqlite
      .prepare('SELECT * FROM workspace_invitations WHERE workspace_id = ? AND code_digest = ?')
      .get(input.workspaceId, input.codeDigest) as WorkspaceInvitationRowData | undefined;
    if (!existing) return { kind: 'denied' };
    if (existing.invitee_user_id !== null && existing.invitee_user_id !== input.callerUserId) {
      return { kind: 'denied' };
    }
    const existingMember = wsSqlite
      .prepare('SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(input.workspaceId, input.callerUserId) as { status: string } | undefined;
    if (existingMember?.status === 'active') {
      return { kind: 'denied' };
    }
    const projected = projectWorkspaceInvitationRow(existing, input.now);
    if (projected.effectiveStatus !== 'pending') {
      return { kind: 'denied' };
    }
    verifyObjectFactGate({
      ownerModule: 'Identity',
      object: 'Membership',
      originalKey: `${input.workspaceId}:${existing.invitation_id}`,
      versionEvidence: {
        kind: 'revision',
        expected: existing.revision,
        actual: existing.revision,
      },
      liveAuthority: true,
    });
    const changed = wsSqlite
      .prepare(
        `UPDATE workspace_invitations
         SET status = 'accepted',
             invitee_user_id = ?,
             accepted_at = ?,
             revision = revision + 1,
             updated_at = ?
         WHERE invitation_id = ? AND workspace_id = ? AND code_digest = ?
           AND status = 'pending' AND julianday(expires_at) > julianday(?)
           AND (invitee_user_id IS NULL OR invitee_user_id = ?)
           AND revision = ?`
      )
      .run(
        input.callerUserId,
        nowIso,
        nowIso,
        existing.invitation_id,
        input.workspaceId,
        input.codeDigest,
        nowIso,
        input.callerUserId,
        existing.revision
      );
    if (changed.changes !== 1) {
      return { kind: 'denied' };
    }
    const admitted = admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
      workspaceId: input.workspaceId,
      userId: input.callerUserId,
      ownerUserId: input.ownerUserId,
      invitationId: existing.invitation_id,
      nowIso,
      allowRejoin: true,
      revokePendingInvites: true,
    });
    if (input.receipt) {
      recordWorkspaceCommandReceiptInDb(wsSqlite, {
        ...input.receipt,
        responseId: existing.invitation_id,
      });
    }
    const row = wsSqlite
      .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
      .get(existing.invitation_id) as WorkspaceInvitationRowData;
    return {
      kind: 'accepted',
      invitation: projectWorkspaceInvitationRow(row, input.now),
      member: admitted.member,
    };
  }

  if (input.action === 'accept') {
    const existing = wsSqlite
      .prepare(
        'SELECT * FROM workspace_invitations WHERE invitation_id = ? AND workspace_id = ? AND invitee_user_id = ?'
      )
      .get(input.invitationId, input.workspaceId, input.inviteeUserId) as
      | WorkspaceInvitationRowData
      | undefined;
    if (!existing) return { kind: 'denied' };
    const projected = projectWorkspaceInvitationRow(existing, input.now);
    if (projected.effectiveStatus !== 'pending' || existing.revision !== input.expectedRevision) {
      return classifyInvitationFailureInDb(existing, input.expectedRevision, input.now);
    }
    verifyObjectFactGate({
      ownerModule: 'Identity',
      object: 'Membership',
      originalKey: `${input.workspaceId}:${input.invitationId}`,
      versionEvidence: {
        kind: 'revision',
        expected: input.expectedRevision,
        actual: existing.revision,
      },
      liveAuthority: true,
    });
    const changed = wsSqlite
      .prepare(
        `UPDATE workspace_invitations
         SET status = 'accepted', accepted_at = ?, revision = revision + 1, updated_at = ?
         WHERE invitation_id = ? AND workspace_id = ? AND invitee_user_id = ?
           AND status = 'pending' AND julianday(expires_at) > julianday(?) AND revision = ?`
      )
      .run(
        nowIso,
        nowIso,
        input.invitationId,
        input.workspaceId,
        input.inviteeUserId,
        nowIso,
        input.expectedRevision
      );
    if (changed.changes !== 1) {
      const latest = wsSqlite
        .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
        .get(input.invitationId) as WorkspaceInvitationRowData | undefined;
      return classifyInvitationFailureInDb(latest, input.expectedRevision, input.now);
    }
    const admitted = admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
      workspaceId: input.workspaceId,
      userId: input.inviteeUserId,
      ownerUserId: input.ownerUserId,
      invitationId: input.invitationId,
      nowIso,
      allowRejoin: true,
    });
    if (input.receipt) {
      recordWorkspaceCommandReceiptInDb(wsSqlite, {
        ...input.receipt,
        responseId: input.invitationId,
      });
    }
    const row = wsSqlite
      .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
      .get(input.invitationId) as WorkspaceInvitationRowData;
    return {
      kind: 'accepted',
      invitation: projectWorkspaceInvitationRow(row, input.now),
      member: admitted.member,
    };
  }

  if (input.action === 'decline') {
    const existing = wsSqlite
      .prepare(
        'SELECT * FROM workspace_invitations WHERE invitation_id = ? AND workspace_id = ? AND invitee_user_id = ?'
      )
      .get(input.invitationId, input.workspaceId, input.inviteeUserId) as
      | WorkspaceInvitationRowData
      | undefined;
    if (!existing) return { kind: 'denied' };
    const projected = projectWorkspaceInvitationRow(existing, input.now);
    if (projected.effectiveStatus !== 'pending' || existing.revision !== input.expectedRevision) {
      return classifyInvitationFailureInDb(existing, input.expectedRevision, input.now);
    }
    verifyObjectFactGate({
      ownerModule: 'Identity',
      object: 'Membership',
      originalKey: `${input.workspaceId}:${input.invitationId}`,
      versionEvidence: {
        kind: 'revision',
        expected: input.expectedRevision,
        actual: existing.revision,
      },
      liveAuthority: true,
    });
    const changed = wsSqlite
      .prepare(
        `UPDATE workspace_invitations
         SET status = 'declined', declined_at = ?, revision = revision + 1, updated_at = ?
         WHERE invitation_id = ? AND workspace_id = ? AND invitee_user_id = ?
           AND status = 'pending' AND julianday(expires_at) > julianday(?) AND revision = ?`
      )
      .run(
        nowIso,
        nowIso,
        input.invitationId,
        input.workspaceId,
        input.inviteeUserId,
        nowIso,
        input.expectedRevision
      );
    if (changed.changes !== 1) {
      return classifyInvitationFailureInDb(existing, input.expectedRevision, input.now);
    }
    if (input.receipt) {
      recordWorkspaceCommandReceiptInDb(wsSqlite, {
        ...input.receipt,
        responseId: input.invitationId,
      });
    }
    const row = wsSqlite
      .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
      .get(input.invitationId) as WorkspaceInvitationRowData;
    return { kind: 'declined', invitation: projectWorkspaceInvitationRow(row, input.now) };
  }

  // revoke
  const existing = wsSqlite
    .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ? AND workspace_id = ?')
    .get(input.invitationId, input.workspaceId) as WorkspaceInvitationRowData | undefined;
  if (!existing) return { kind: 'denied' };
  const projected = projectWorkspaceInvitationRow(existing, input.now);
  if (
    existing.status !== 'pending' ||
    (!input.allowExpired && projected.effectiveStatus !== 'pending') ||
    existing.revision !== input.expectedRevision
  ) {
    return classifyInvitationFailureInDb(existing, input.expectedRevision, input.now);
  }
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${input.workspaceId}:${input.invitationId}`,
    versionEvidence: {
      kind: 'revision',
      expected: input.expectedRevision,
      actual: existing.revision,
    },
    liveAuthority: true,
  });
  const changed = drizzle(wsSqlite)
    .update(workspaceInvitations)
    .set({
      status: 'revoked',
      revokedAt: nowIso,
      revision: sql`${workspaceInvitations.revision} + 1`,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(workspaceInvitations.invitationId, input.invitationId),
        eq(workspaceInvitations.workspaceId, input.workspaceId),
        eq(workspaceInvitations.status, 'pending'),
        eq(workspaceInvitations.revision, input.expectedRevision),
        input.allowExpired
          ? undefined
          : sql`julianday(${workspaceInvitations.expiresAt}) > julianday(${nowIso})`
      )
    )
    .run();
  if (changed.changes !== 1) {
    return classifyInvitationFailureInDb(existing, input.expectedRevision, input.now);
  }
  if (input.receipt) {
    recordWorkspaceCommandReceiptInDb(wsSqlite, {
      ...input.receipt,
      responseId: input.invitationId,
    });
  }
  const row = wsSqlite
    .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
    .get(input.invitationId) as WorkspaceInvitationRowData;
  return { kind: 'revoked', invitation: projectWorkspaceInvitationRow(row, input.now) };
}

export type WorkspaceMemberRemoveResult =
  | { readonly kind: 'removed'; readonly member: WorkspaceMember }
  | { readonly kind: 'owner_transfer_required' }
  | { readonly kind: 'revision_conflict'; readonly member: WorkspaceMember }
  | { readonly kind: 'denied' };

/**
 * Identity P04 Writer 3 (Removal): tombstones one active non-owner member in Workspace DB
 * with real revision gate verification and atomic optional Workspace receipt.
 */
export function removeWorkspaceMemberInWorkspaceDb(
  wsSqlite: Database.Database,
  input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly memberUserId: string;
    readonly expectedRevision: number;
    readonly nowIso: string;
    readonly receipt?: Omit<WorkspaceReceiptCommitInput, 'responseId'>;
  }
): WorkspaceMemberRemoveResult {
  if (!wsSqlite.inTransaction) {
    throw new Error('Workspace membership removal requires a Workspace DB transaction.');
  }
  if (input.receipt) {
    const priorReceipt = readWorkspaceCommandReceiptInDb(wsSqlite, input.receipt.key);
    if (priorReceipt) {
      if (
        priorReceipt.input_hash !== input.receipt.inputHash ||
        priorReceipt.command_name !== input.receipt.command ||
        priorReceipt.scope_json !== input.receipt.scopeJson ||
        priorReceipt.response_id !== input.memberUserId
      ) {
        throw new Error('Workspace command receipt conflicts with an existing original key.');
      }
      const replayedMember = wsSqlite
        .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .get(input.workspaceId, input.memberUserId) as WorkspaceMemberRowData | undefined;
      if (!replayedMember) {
        throw new Error('Workspace removal receipt points to a missing member.');
      }
      return {
        kind: 'removed',
        member: projectWorkspaceMemberRow(replayedMember, input.ownerUserId),
      };
    }
  }
  if (input.memberUserId === input.ownerUserId) {
    return { kind: 'owner_transfer_required' };
  }
  const existing = wsSqlite
    .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(input.workspaceId, input.memberUserId) as WorkspaceMemberRowData | undefined;
  if (!existing) return { kind: 'denied' };
  if (existing.status === 'removed' || existing.revision !== input.expectedRevision) {
    return {
      kind: 'revision_conflict',
      member: projectWorkspaceMemberRow(existing, input.ownerUserId),
    };
  }
  verifyObjectFactGate({
    ownerModule: 'Identity',
    object: 'Membership',
    originalKey: `${input.workspaceId}:${input.memberUserId}`,
    versionEvidence: {
      kind: 'revision',
      expected: input.expectedRevision,
      actual: existing.revision,
    },
    liveAuthority: true,
  });
  const changed = wsSqlite
    .prepare(
      `UPDATE workspace_members
       SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND revision = ?`
    )
    .run(input.nowIso, input.nowIso, input.workspaceId, input.memberUserId, input.expectedRevision);
  if (changed.changes !== 1) {
    const latest = wsSqlite
      .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(input.workspaceId, input.memberUserId) as WorkspaceMemberRowData | undefined;
    return latest
      ? { kind: 'revision_conflict', member: projectWorkspaceMemberRow(latest, input.ownerUserId) }
      : { kind: 'denied' };
  }
  if (input.receipt) {
    recordWorkspaceCommandReceiptInDb(wsSqlite, {
      ...input.receipt,
      responseId: input.memberUserId,
    });
  }
  const saved = wsSqlite
    .prepare('SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .get(input.workspaceId, input.memberUserId) as WorkspaceMemberRowData;
  return { kind: 'removed', member: projectWorkspaceMemberRow(saved, input.ownerUserId) };
}

/**
 * Same-deployment restore (W7 -> W1): projects current predecessor membership tombstones and
 * invitation decisions onto the staged candidate DB so an older backup never resurrects removed
 * members or revoked/expired invites.
 */
export function reconcileRestoredWorkspaceMembershipInDb(
  candidateSqlite: Database.Database,
  input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly dataRoot: string;
    readonly predecessorGeneration: number;
    readonly predecessorMembers: readonly WorkspaceMemberRowData[];
    readonly predecessorInvitations: readonly WorkspaceInvitationRowData[];
    readonly nowIso: string;
  }
): void {
  const run = () => {
    // 1. Reconcile invitations: predecessor terminal decisions and revocations take precedence;
    // any stale pending invite from an older backup not still pending in predecessor is revoked.
    const predecessorInviteById = new Map(
      input.predecessorInvitations.map((inv) => [inv.invitation_id, inv])
    );
    const candidateInvites = readWorkspaceInvitationRowsFromSqlite(
      candidateSqlite,
      input.workspaceId
    );
    for (const inv of candidateInvites) {
      const current = predecessorInviteById.get(inv.invitation_id);
      if (!current && inv.status === 'pending') {
        candidateSqlite
          .prepare(
            `UPDATE workspace_invitations
             SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
             WHERE invitation_id = ? AND status = 'pending'`
          )
          .run(input.nowIso, input.nowIso, inv.invitation_id);
      }
    }
    // Apply non-pending (revoked/declined/accepted) predecessor rows before pending rows so partial
    // unique index workspace_invitations_pending_idx cannot collide while replacing an older invite.
    const orderedPredecessorInvites = [...input.predecessorInvitations].sort((left, right) => {
      if (left.status === 'pending' && right.status !== 'pending') return 1;
      if (left.status !== 'pending' && right.status === 'pending') return -1;
      return compareCodeUnits(left.invitation_id, right.invitation_id);
    });
    for (const pred of orderedPredecessorInvites) {
      candidateSqlite
        .prepare(
          `INSERT INTO workspace_invitations (
            invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest, status,
            expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(invitation_id) DO UPDATE SET
            invitee_user_id = excluded.invitee_user_id,
            code_digest = excluded.code_digest,
            status = excluded.status,
            expires_at = excluded.expires_at,
            accepted_at = excluded.accepted_at,
            declined_at = excluded.declined_at,
            revoked_at = excluded.revoked_at,
            revision = MAX(workspace_invitations.revision, excluded.revision),
            updated_at = excluded.updated_at`
        )
        .run(
          pred.invitation_id,
          pred.workspace_id,
          pred.invitee_user_id,
          pred.inviter_user_id,
          pred.code_digest ?? null,
          pred.status,
          pred.expires_at,
          pred.accepted_at,
          pred.declined_at,
          pred.revoked_at,
          pred.revision,
          pred.created_at,
          pred.updated_at
        );
    }

    // 2. Reconcile members: predecessor authoritative roster & tombstones win over backup bytes.
    const predecessorMemberByUser = new Map(input.predecessorMembers.map((m) => [m.user_id, m]));
    const candidateMembers = readWorkspaceMembershipRowsFromSqlite(
      candidateSqlite,
      input.workspaceId
    );
    for (const m of candidateMembers) {
      if (!predecessorMemberByUser.has(m.user_id) && m.status === 'active') {
        const removed = removeWorkspaceMemberInWorkspaceDb(candidateSqlite, {
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          memberUserId: m.user_id,
          expectedRevision: m.revision,
          nowIso: input.nowIso,
        });
        if (removed.kind !== 'removed')
          throw new Error('Restored Workspace candidate has an unproved active membership.');
      }
    }
    for (const pred of input.predecessorMembers) {
      candidateSqlite
        .prepare(
          `INSERT INTO workspace_members (
            workspace_id, user_id, status, invitation_id,
            joined_at, removed_at, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, user_id) DO UPDATE SET
            status = excluded.status,
            invitation_id = excluded.invitation_id,
            removed_at = excluded.removed_at,
            revision = MAX(workspace_members.revision, excluded.revision),
            updated_at = excluded.updated_at`
        )
        .run(
          pred.workspace_id,
          pred.user_id,
          pred.status,
          pred.invitation_id,
          pred.joined_at,
          pred.removed_at,
          pred.revision,
          pred.created_at,
          pred.updated_at
        );
    }
    // Verify current Core owner is active in the candidate generation before W1.
    const ownerRow = candidateSqlite
      .prepare('SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .get(input.workspaceId, input.ownerUserId) as { status: string } | undefined;
    if (ownerRow?.status !== 'active') {
      throw new Error('Restored Workspace candidate lacks an active current owner membership.');
    }
    const source = getOrOpenWorkerReadHandle(
      input.dataRoot,
      input.workspaceId,
      input.predecessorGeneration
    );
    if (!source) throw new Error('Workspace sharing receipt source is unavailable.');
    const placeholders = sharingReceiptCommands.map(() => '?').join(', ');
    const receipts = source
      .prepare(
        `SELECT request_key, command_name, request_id, scope_json, input_hash,
                response_kind, response_id, response_json, created_at, expires_at
         FROM idempotency_requests
         WHERE command_name IN (${placeholders})
           AND (expires_at IS NULL OR expires_at > ?)`
      )
      .all(...sharingReceiptCommands, input.nowIso) as StoredWorkspaceReceiptRow[];
    for (const receipt of receipts) {
      const effectRetained =
        receipt.response_id !== null &&
        (receipt.response_kind === 'workspace_invitation'
          ? predecessorInviteById.has(receipt.response_id)
          : (receipt.response_kind === 'workspace_member' ||
              receipt.response_kind === 'workspace_recovery_admission') &&
            predecessorMemberByUser.has(receipt.response_id));
      if (!effectRetained) continue;
      const previous = readWorkspaceCommandReceiptInDb(candidateSqlite, receipt.request_key);
      if (previous) {
        if (!isDeepStrictEqual(previous, receipt))
          throw new Error('Restore changes an original Workspace sharing receipt.');
        continue;
      }
      candidateSqlite
        .prepare(
          `INSERT INTO idempotency_requests (
            request_key, command_name, request_id, scope_json, input_hash,
            response_kind, response_id, response_json, created_at, expires_at, schema_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          receipt.request_key,
          receipt.command_name,
          receipt.request_id,
          receipt.scope_json,
          receipt.input_hash,
          receipt.response_kind,
          receipt.response_id,
          receipt.response_json,
          receipt.created_at,
          receipt.expires_at
        );
    }
  };
  candidateSqlite.transaction(run).immediate();
}

/**
 * Cross-deployment MOVE (move-in): strips all source members/invitations from the staged candidate,
 * seeds only explicit 1:1 mapped active target owner + members via P04, and verifies the staged roster.
 */
export function seedMovedWorkspaceMembershipInDb(
  candidateSqlite: Database.Database,
  input: {
    readonly workspaceId: string;
    readonly targetOwnerId: string;
    readonly targetMemberUserIds: readonly string[];
    readonly nowIso: string;
  }
): void {
  const expectedMembers = [...new Set([input.targetOwnerId, ...input.targetMemberUserIds])].sort();
  const run = () => {
    // Source members and pending invitations from the source deployment cannot take effect on target.
    const deletePlaceholders = sharingReceiptCommands.map(() => '?').join(', ');
    candidateSqlite
      .prepare(`DELETE FROM idempotency_requests WHERE command_name IN (${deletePlaceholders})`)
      .run(...sharingReceiptCommands);
    candidateSqlite.exec('DROP TRIGGER IF EXISTS workspace_member_tombstone_delete_guard');
    candidateSqlite
      .prepare('DELETE FROM workspace_members WHERE workspace_id = ?')
      .run(input.workspaceId);
    candidateSqlite
      .prepare('DELETE FROM workspace_invitations WHERE workspace_id = ?')
      .run(input.workspaceId);
    candidateSqlite.exec(`CREATE TRIGGER workspace_member_tombstone_delete_guard
      BEFORE DELETE ON workspace_members
      BEGIN SELECT RAISE(ABORT, 'workspace_member_tombstone_required'); END`);

    for (const userId of expectedMembers) {
      admitWorkspaceMemberInWorkspaceDb(candidateSqlite, {
        workspaceId: input.workspaceId,
        userId,
        ownerUserId: input.targetOwnerId,
        invitationId: null,
        nowIso: input.nowIso,
        allowRejoin: false,
      });
    }
    const actualMembers = listActiveWorkspaceMemberIdsFromSqlite(
      candidateSqlite,
      input.workspaceId
    );
    if (
      actualMembers.length !== expectedMembers.length ||
      actualMembers.some((id, idx) => id !== expectedMembers[idx])
    ) {
      throw new Error('Staged MOVE Workspace roster does not match explicit target mapping.');
    }
  };
  candidateSqlite.transaction(run).immediate();
}

// ============================================================================
// Pure StorageReadTx participants for off-Main Core & Workspace authority reads
// ============================================================================

function collectCoreUserFactInTx(
  tx: StorageReadTx,
  userMap: Record<string, WorkspaceAuthorityUserFact>,
  userId: string,
  includeAdminTokens: boolean,
  tokensById: Record<string, OpenKitAccessTokenRecord>,
  collectTokenLineage: (token: OpenKitAccessTokenRecord) => void
): void {
  const existing = userMap[userId];
  let active: boolean;
  let kind: string | null;
  let personalWorkspaceId: string | null;
  if (existing) {
    active = existing.active;
    kind = existing.kind;
    personalWorkspaceId = existing.personalWorkspaceId ?? null;
  } else if (!isEntityId('usr', userId)) {
    active = false;
    kind = null;
    personalWorkspaceId = null;
  } else {
    const row = tx.get<{
      status: string;
      kind: string;
      personalWorkspaceId: string | null;
    }>(
      'SELECT status, kind, personal_workspace_id AS personalWorkspaceId FROM users WHERE id = ?',
      userId
    );
    active = row?.status === 'active';
    kind = row?.kind ?? null;
    personalWorkspaceId = row?.personalWorkspaceId ?? null;
  }
  if (
    !includeAdminTokens ||
    existing?.ownedServerAdminTokens !== undefined ||
    existing?.defaultServerAdminTokenUnsupported
  ) {
    if (!existing) userMap[userId] = { active, kind, personalWorkspaceId };
    return;
  }
  const ownedServerAdminTokens = active ? listOwnedServerAdminTokenRecordsInTx(tx, userId) : [];
  let defaultServerAdminTokenId: string | null = null;
  let defaultServerAdminTokenUnsupported = false;
  if (active && ownedServerAdminTokens.length > 0) {
    try {
      defaultServerAdminTokenId = readDefaultServerAdminTokenIdInTx(tx, userId);
    } catch {
      defaultServerAdminTokenUnsupported = true;
    }
  }
  userMap[userId] = {
    active,
    kind,
    personalWorkspaceId,
    ownedServerAdminTokens,
    defaultServerAdminTokenId,
    ...(defaultServerAdminTokenUnsupported ? { defaultServerAdminTokenUnsupported: true } : {}),
  };
  for (const token of ownedServerAdminTokens) {
    tokensById[token.tokenId] = token;
    collectTokenLineage(token);
  }
}

/** Reads Core registry and actor authority facts inside one off-Main Core read transaction. */
export function readCoreAuthorityFactsInTx(
  tx: StorageReadTx,
  input: {
    readonly dataRoot: string;
    readonly mode: 'workspace' | 'all';
    readonly targetWorkspaceId?: string | undefined;
    readonly actor?: WorkspaceAuthorityActorInput | undefined;
  }
): {
  readonly authority: WorkspaceAuthorityCoreSnapshot;
  readonly visibleWorkspaces: readonly {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly generation: number;
    readonly lifecycleState: 'active' | 'archiving' | 'archived';
  }[];
} {
  const workspaces: Record<string, WorkspaceAuthorityRegistryFact> = {};
  let workspacesComplete = false;
  let activeWorkspaceIds: string[] | undefined;
  const visibleWorkspaces: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly generation: number;
    readonly lifecycleState: 'active' | 'archiving' | 'archived';
  }[] = [];

  interface RawRegistryRow {
    workspaceId: string;
    ownerUserId: string;
    status: WorkspaceRegistryStatus;
    lifecycleState: 'active' | 'archiving' | 'archived' | 'restoring' | 'deleted';
    activeDbGeneration: number | null;
    deleteAfter: number;
    revision: number;
  }

  const projectRegistry = (row: RawRegistryRow): WorkspaceAuthorityRegistryFact => ({
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    status: row.status,
    lifecycleState: row.lifecycleState,
    generation: row.activeDbGeneration,
    deleteAfter: row.deleteAfter ? 1 : 0,
    revision: row.revision,
  });

  if (input.mode === 'workspace' && input.targetWorkspaceId) {
    const row = tx.get<RawRegistryRow>(
      `SELECT workspace_id AS workspaceId, owner_user_id AS ownerUserId, status,
              lifecycle_state AS lifecycleState, active_db_generation AS activeDbGeneration,
              delete_after AS deleteAfter, revision
       FROM workspace_registry
       WHERE workspace_id = ?`,
      input.targetWorkspaceId
    );
    workspacesComplete = true;
    if (row) {
      workspaces[row.workspaceId] = projectRegistry(row);
      if (
        row.status === 'active' &&
        (row.lifecycleState === 'active' ||
          row.lifecycleState === 'archiving' ||
          row.lifecycleState === 'archived') &&
        row.activeDbGeneration !== null
      ) {
        visibleWorkspaces.push({
          workspaceId: row.workspaceId,
          ownerUserId: row.ownerUserId,
          generation: row.activeDbGeneration,
          lifecycleState: row.lifecycleState,
        });
      }
    }
  } else {
    const rows = tx.all<RawRegistryRow>(
      `SELECT workspace_id AS workspaceId, owner_user_id AS ownerUserId, status,
              lifecycle_state AS lifecycleState, active_db_generation AS activeDbGeneration,
              delete_after AS deleteAfter, revision
       FROM workspace_registry
       WHERE status = 'active' AND lifecycle_state != 'deleted'
       ORDER BY workspace_id ASC
       LIMIT ?`,
      maxAuthorityWorkspaceRows + 1
    );
    if (rows.length <= maxAuthorityWorkspaceRows) {
      workspacesComplete = true;
      activeWorkspaceIds = [];
      for (const row of rows) {
        workspaces[row.workspaceId] = projectRegistry(row);
        activeWorkspaceIds.push(row.workspaceId);
        if (
          (row.lifecycleState === 'active' ||
            row.lifecycleState === 'archiving' ||
            row.lifecycleState === 'archived') &&
          row.activeDbGeneration !== null
        ) {
          visibleWorkspaces.push({
            workspaceId: row.workspaceId,
            ownerUserId: row.ownerUserId,
            generation: row.activeDbGeneration,
            lifecycleState: row.lifecycleState,
          });
        }
      }
    }
  }

  const userMap: Record<string, WorkspaceAuthorityUserFact> = {};
  const tokensById: Record<string, OpenKitAccessTokenRecord> = {};
  let presentedSession: { readonly userId: string; readonly expiresAt: number } | null | undefined;

  if (input.actor) {
    const walkedTokens = new Set<string>();
    const collectTokenLineage = (start: OpenKitAccessTokenRecord): void => {
      const loadToken = (tokenId: string): OpenKitAccessTokenRecord | null => {
        if (Object.hasOwn(tokensById, tokenId)) return tokensById[tokenId]!;
        const loaded = getOpenKitAccessTokenRecordInTx(tx, tokenId);
        if (loaded) tokensById[tokenId] = loaded;
        return loaded;
      };
      if (start.principalRef && !start.principalRef.delegation) {
        loadToken(start.principalRef.id);
      }
      let current: OpenKitAccessTokenRecord | null = start;
      let delegatedOwner: string | null = null;
      for (let depth = 0; depth < 64 && current; depth += 1) {
        if (walkedTokens.has(current.tokenId)) break;
        walkedTokens.add(current.tokenId);
        collectCoreUserFactInTx(
          tx,
          userMap,
          current.ownerUserId,
          false,
          tokensById,
          collectTokenLineage
        );
        if (current.principalRef?.delegation === 'operations') {
          delegatedOwner = current.ownerUserId;
        }
        const issuer = current.issuerRef;
        if (!issuer) {
          if (delegatedOwner) {
            collectCoreUserFactInTx(
              tx,
              userMap,
              delegatedOwner,
              true,
              tokensById,
              collectTokenLineage
            );
          }
          break;
        }
        if (issuer.kind === 'user') {
          collectCoreUserFactInTx(tx, userMap, issuer.id, true, tokensById, collectTokenLineage);
          break;
        }
        current = loadToken(issuer.id);
      }
    };

    collectCoreUserFactInTx(
      tx,
      userMap,
      input.actor.userId,
      input.actor.kind === 'session' && Boolean(input.actor.adminTokenId),
      tokensById,
      collectTokenLineage
    );

    if (input.actor.kind === 'session' && input.actor.sessionId) {
      const row = tx.get<{ userId: string; expiresAt: number }>(
        'SELECT user_id AS userId, expires_at AS expiresAt FROM session WHERE id = ?',
        input.actor.sessionId
      );
      presentedSession = row ? { userId: row.userId, expiresAt: row.expiresAt } : null;
    }

    if (input.actor.kind === 'token' && input.actor.tokenId) {
      const token = getOpenKitAccessTokenRecordInTx(tx, input.actor.tokenId);
      if (token) {
        tokensById[token.tokenId] = token;
        collectTokenLineage(token);
      }
    }
  }

  return {
    authority: {
      dataRoot: input.dataRoot,
      mode: input.mode,
      ...(input.targetWorkspaceId ? { targetWorkspaceId: input.targetWorkspaceId } : {}),
      workspaces,
      workspacesComplete,
      ...(activeWorkspaceIds !== undefined ? { activeWorkspaceIds } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(presentedSession !== undefined ? { presentedSession } : {}),
      users: userMap,
      tokensById,
    },
    visibleWorkspaces,
  };
}

/** Reads selected membership & invitation rows from one Workspace DB generation inside a read tx. */
export function readWorkspaceMembershipSnapshotInTx(
  tx: StorageReadTx,
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly generation: number;
    readonly selection: WorkspaceMembershipSelection;
  }
): WorkspaceMembershipSnapshot {
  const { selection, workspaceId } = input;
  let invitations: WorkspaceInvitationRowData[] = [];
  if (
    selection.listInvitations ||
    selection.inviteeUserId ||
    selection.invitationId ||
    selection.codeDigest
  ) {
    if (selection.listInvitations) {
      invitations = tx.all<WorkspaceInvitationRowData>(
        `SELECT * FROM workspace_invitations
         WHERE workspace_id = ?
         ORDER BY created_at DESC, invitation_id DESC
         LIMIT ?`,
        workspaceId,
        maxMembershipListRows + 1
      );
    } else {
      const ors: string[] = [];
      const params: unknown[] = [workspaceId];
      if (selection.inviteeUserId) {
        ors.push('invitee_user_id = ?');
        params.push(selection.inviteeUserId);
      }
      if (selection.invitationId) {
        ors.push('invitation_id = ?');
        params.push(selection.invitationId);
      }
      if (selection.codeDigest) {
        ors.push('code_digest = ?');
        params.push(selection.codeDigest);
      }
      params.push(maxMembershipListRows + 1);
      invitations = tx.all<WorkspaceInvitationRowData>(
        `SELECT * FROM workspace_invitations
         WHERE workspace_id = ? AND (${ors.join(' OR ')})
         ORDER BY created_at DESC, invitation_id DESC
         LIMIT ?`,
        ...params
      );
    }
    if (invitations.length > maxMembershipListRows) {
      throw new WorkspaceMembershipListLimit('Workspace invitation list exceeds its limit.');
    }
  }

  const inviterUserId = selection.invitationId
    ? invitations.find((row) => row.invitation_id === selection.invitationId)?.inviter_user_id
    : selection.codeDigest
      ? invitations.find((row) => row.code_digest === selection.codeDigest)?.inviter_user_id
      : undefined;

  const userIds = [
    ...new Set([...(selection.memberUserIds ?? []), ...(inviterUserId ? [inviterUserId] : [])]),
  ];

  let members: WorkspaceMemberRowData[] = [];
  if (selection.listMembers) {
    members = tx.all<WorkspaceMemberRowData>(
      `SELECT * FROM workspace_members
       WHERE workspace_id = ?
       ORDER BY user_id ASC
       LIMIT ?`,
      workspaceId,
      maxMembershipListRows + 1
    );
  } else if (userIds.length > 0) {
    const placeholders = userIds.map(() => '?').join(', ');
    members = tx.all<WorkspaceMemberRowData>(
      `SELECT * FROM workspace_members
       WHERE workspace_id = ? AND user_id IN (${placeholders})
       ORDER BY user_id ASC
       LIMIT ?`,
      workspaceId,
      ...userIds,
      maxMembershipListRows + 1
    );
  }
  if (members.length > maxMembershipListRows) {
    throw new WorkspaceMembershipListLimit('Workspace member list exceeds its limit.');
  }

  return {
    dataRoot: input.dataRoot,
    workspaceId,
    generation: input.generation,
    members,
    invitations,
  };
}

let workerRegistered = false;

/** Registers the Worker-thread generation-keyed membership reader and writer (idempotent). */
export function registerWorkspaceMembershipNativeWorker(): void {
  if (workerRegistered) return;
  workerRegistered = true;
  registerWorkspaceMembershipReader({
    readWorkspaceSnapshot: readWorkspaceMembershipSnapshotInWorker,
    closeHandle: closeWorkspaceMembershipReaderHandle,
  });
  registerWorkspaceMembershipWriter({
    writeInvitation: (dataRoot, generation, input) =>
      withWorkspaceMembershipWriteTransaction(dataRoot, input.workspaceId, generation, (wsSqlite) =>
        writeWorkspaceInvitationInWorkspaceDb(wsSqlite, input)
      ),
    admitMember: (dataRoot, generation, input) =>
      withWorkspaceMembershipWriteTransaction(
        dataRoot,
        input.workspaceId,
        generation,
        (wsSqlite) => {
          const admitted = admitWorkspaceMemberInWorkspaceDb(wsSqlite, input);
          if (input.recoveryReceipt) {
            recordWorkspaceCommandReceiptInDb(wsSqlite, {
              ...input.recoveryReceipt,
              responseKind: 'workspace_recovery_admission',
              responseId: input.userId,
              responseJson: JSON.stringify({ revision: admitted.member.revision }),
            });
          }
          return admitted;
        }
      ),
    removeMember: (dataRoot, generation, input) =>
      withWorkspaceMembershipWriteTransaction(dataRoot, input.workspaceId, generation, (wsSqlite) =>
        removeWorkspaceMemberInWorkspaceDb(wsSqlite, input)
      ),
  });
}

// Auto-register the Worker-thread generation-keyed reader and writer whenever this Worker-only module loads.
registerWorkspaceMembershipNativeWorker();
