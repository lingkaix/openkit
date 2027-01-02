import { join } from 'node:path';
import {
  AccessTokenIdSchema,
  allocateEntityId,
  isEntityId,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  RequestIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import type { WorkspaceRegistryStatus } from '@openkit/protocol/retained';
import { z } from 'zod';
import type { RevisionOrigin } from '../config/configuration-revisions.js';
import {
  evaluateNanoHostTransportTokenUsability,
  type NanoHostTransportTokenUsabilityInput,
} from '../hosts/nanohost-transport-token.js';
import { isServerUserProhibitionStatement } from '../policy/default-policy.js';
import {
  countPublishedPolicyRevisionsInTx,
  getCachedCompiledPolicyDocument,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
} from '../policy/policy-revision-sql.js';
import { canPersonChangePolicy } from '../policy/workspace-access.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type EarlierRequest,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { readInstallationAuditIdInTx } from '../storage/installation-audit.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';
import { coreTarget } from '../storage/workspace-target.js';
import { notifyVaultEnding } from '../vault/vault-endings.js';
import {
  ControlAccessTokenVerificationSchema,
  evaluateOpenKitAccessTokenUsability,
} from './access-token.js';
import {
  type ControlAccessTokenLifecycle,
  type ControlAccessTokenLifecycleResult,
  ControlAccessTokenLifecycleResultSchema,
  ControlAccessTokenLifecycleSchema,
} from './access-token-lifecycle-codecs.js';
import type {
  OpenKitAccessTokenRecord,
  VerifiedOpenKitAccessTokenRecord,
} from './access-token-store.js';
import {
  applyControlAdminRecoveryInTx,
  type ControlAdminRecoveryInput,
  ControlAdminRecoveryInputSchema,
} from './admin-recovery-native.js';
import {
  type ControlBetterAuthInput,
  ControlBetterAuthInputSchema,
  ControlBetterAuthResultSchema,
} from './better-auth-codecs.js';
import {
  applyControlBetterAuthInTx,
  type BetterAuthReadQuery,
  BetterAuthReadQuerySchema,
  type BetterAuthTxOutcome,
  betterAuthRequestedKey,
  betterAuthResultKey,
  readBetterAuthInTx,
} from './better-auth-native.js';
import {
  type ControlBootstrapConsume,
  type ControlBootstrapConsumeResult,
  ControlBootstrapConsumeResultSchema,
  ControlBootstrapConsumeSchema,
} from './bootstrap-consume-codecs.js';
import {
  type ControlBootstrapEnsure,
  ControlBootstrapEnsureResultSchema,
  ControlBootstrapEnsureSchema,
} from './bootstrap-ensure-codecs.js';
import {
  consumeServerBootstrapTokenInTx,
  ensureServerBootstrapTokenInTx,
  isServerBootstrapCompleteInTx,
  precheckBootstrapTokenInTx,
  readBootstrapSettingInTx,
} from './bootstrap-ensure-native.js';
import {
  activeUserDisplayName,
  isCanonicalUserActiveInTx,
  lookupCanonicalUserInTx,
  readSignInFactsInTx,
  type SignInFacts,
} from './canonical-user-records.js';
import {
  type ChannelTokenGrant,
  ChannelTokenGrantSchema,
  type ChannelTokenSettlement,
  ChannelTokenSettlementSchema,
  type ChannelTokensQuery,
  ChannelTokensQuerySchema,
  grantChannelTokenInTx,
  listChannelTokensInTx,
  settleChannelTokensInTx,
} from './channel-token-tx.js';
import type { Actor } from './identity.js';
import {
  applyControlAccessTokenLifecycleInTx,
  eligibleDelegationTargetInTx,
  evaluateCoreAuthorizationInTx,
  getOpenKitAccessTokenRecordInTx,
  isCurrentDeploymentAdministratorInTx,
  listActiveNonRunOpenKitAccessTokenRecordsInTx,
  listOpenKitAccessTokenRecordsInTx,
  listOwnedServerAdminTokenRecordsInTx,
  permitsNativeEntryInTx,
  presentControlFacts,
  readBootstrapAuthorityInTx,
  readDefaultServerAdminTokenIdInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
  setDefaultServerAdminTokenIdInTx,
  verifyAndRecordOpenKitAccessTokenUseInTx,
} from './identity-tx.js';
import {
  type ControlLocalIdentity,
  ControlLocalIdentityResultSchema,
  ControlLocalIdentitySchema,
} from './local-identity-codecs.js';
import {
  applyUserDisableInTx,
  checkPriorUserDisableAuditInTx,
  requireDisabledUserInTx,
} from './user-disable-native.js';
import type { DisabledCanonicalUser } from './user-lifecycle.js';
import type {
  WorkspaceAuthorityActorInput,
  WorkspaceAuthorityCoreSnapshot,
  WorkspaceAuthorityRegistryFact,
  WorkspaceAuthorityUserFact,
  WorkspaceInvitationRowData,
  WorkspaceMemberRowData,
  WorkspaceMembershipSelection,
  WorkspaceMembershipSnapshot,
} from './workspace-membership-context.js';

const MAX_AUTHORITY_WORKSPACE_ROWS = 4096;
const MAX_MEMBERSHIP_LIST_ROWS = 256;

type CanonicalUserLookupSelector = Parameters<typeof lookupCanonicalUserInTx>[1];

// ============================================================================
// Pure StorageReadTx / StorageWriteTx helpers kept side-effect-free on Main
// ============================================================================

function readLocalUserIdInTx(tx: StorageReadTx): string {
  const rows = tx.all<{ id: string }>("SELECT id FROM users WHERE kind = 'local'");
  if (rows.length !== 1 || !isEntityId('usr', rows[0]?.id)) {
    throw new Error('Canonical local User authority is missing or ambiguous.');
  }
  return rows[0]!.id;
}

function ensureLocalUserInTx(tx: StorageWriteTx, input: ControlLocalIdentity): string {
  const existing = tx.all<{ id: string }>("SELECT id FROM users WHERE kind = 'local'");
  if (existing.length > 0) return readLocalUserIdInTx(tx);
  const count = tx.get<{ count: number }>('SELECT COUNT(*) AS count FROM users');
  if (!input.freshInitialization || (count?.count ?? 0) !== 0) {
    throw new Error('Missing local User on an initialized deployment requires inspection.');
  }
  const now = new Date();
  const nowMs = now.getTime();
  const id = allocateEntityId('usr');
  tx.run(
    `INSERT INTO users (
      id, display_name, email, email_verified, image,
      created_at, updated_at, kind, last_seen_at, status, disabled_at
    ) VALUES (?, 'Local User', 'local@local.openkit.invalid', 0, NULL, ?, ?, 'local', ?, 'active', NULL)`,
    id,
    nowMs,
    nowMs,
    now.toISOString()
  );
  return id;
}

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

export interface ActiveServerPolicyAuthorityFact {
  readonly headRevisionId: string;
  readonly contentDigest: string;
  readonly origin: RevisionOrigin;
  readonly document: PolicyDocumentV1;
  readonly shippedDefaultsApply: boolean;
  readonly writes: number;
  readonly installationAuditId: string | null;
}

export interface CoreAuthorityReadResult {
  readonly authority: WorkspaceAuthorityCoreSnapshot;
  readonly visibleWorkspaces: readonly {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly generation: number;
    readonly lifecycleState: 'active' | 'archiving' | 'archived';
  }[];
  readonly serverPolicy?: ActiveServerPolicyAuthorityFact | undefined;
}

/** Keep verified identity facts separate from a rejected revision. Never turn a broken document into an empty one. */
function readAuthorityRevisionInTx(
  tx: StorageReadTx,
  scope: Parameters<typeof readPolicyRevisionInTx>[1],
  head: string,
  allowUnavailable: boolean
) {
  try {
    return readPolicyRevisionInTx(tx, scope, head);
  } catch (error) {
    if (
      allowUnavailable &&
      error instanceof StorageOperationRefusalError &&
      error.code === 'recovery_required' &&
      error.diagnostic?.owner === 'Policy' &&
      error.diagnostic.stage === 'validate' &&
      error.diagnostic.check?.startsWith('policy-revision-')
    )
      return undefined;
    throw error;
  }
}

function readCoreAuthorityInTx(
  tx: StorageReadTx,
  input: CoreAuthorityReadInput
): CoreAuthorityReadResult {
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

  if (input.mode === 'none') {
    workspacesComplete = false;
  } else if (input.mode === 'workspace' && input.targetWorkspaceId) {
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
      MAX_AUTHORITY_WORKSPACE_ROWS + 1
    );
    if (rows.length <= MAX_AUTHORITY_WORKSPACE_ROWS) {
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

  if (input.mode === 'workspace' && input.targetWorkspaceId) {
    const targetRow = workspaces[input.targetWorkspaceId];
    if (targetRow) {
      collectCoreUserFactInTx(
        tx,
        userMap,
        targetRow.ownerUserId,
        false,
        tokensById,
        collectTokenLineage
      );
    }
  }

  if (input.actor) {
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

  for (const userId of input.extraUserIds ?? []) {
    collectCoreUserFactInTx(tx, userMap, userId, false, tokensById, collectTokenLineage);
  }
  const queriedTokenIds = [...new Set(input.extraTokenIds ?? [])];
  for (const tokenId of queriedTokenIds) {
    const token = getOpenKitAccessTokenRecordInTx(tx, tokenId);
    if (token) {
      tokensById[token.tokenId] = token;
      collectTokenLineage(token);
    }
  }
  for (const userId of input.includeAdminTokensForUserIds ?? []) {
    collectCoreUserFactInTx(tx, userMap, userId, true, tokensById, collectTokenLineage);
  }

  // Read active Server Policy revision and its authors in the SAME ordered Core transaction view.
  let serverPolicy: ActiveServerPolicyAuthorityFact | undefined;
  const serverHeadId = readPolicyHeadIdInTx(tx, { kind: 'server' });
  if (serverHeadId) {
    const revision = readAuthorityRevisionInTx(
      tx,
      { kind: 'server' },
      serverHeadId,
      input.selfProtection === true
    );
    if (revision === null) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Policy',
        check: 'core-authority-server-policy-missing',
        stage: 'load',
      });
    }
    if (revision) {
      const compiled = getCachedCompiledPolicyDocument(
        'server',
        revision.documentSchemaVersion,
        revision.contentDigest,
        revision.document
      );
      for (const id of compiled.referencedHumanIds) {
        collectCoreUserFactInTx(
          tx,
          userMap,
          id,
          compiled.authorIds.includes(id),
          tokensById,
          collectTokenLineage
        );
      }
      const writes = countPublishedPolicyRevisionsInTx(tx, { kind: 'server' });
      const installationAuditId = readInstallationAuditIdInTx(tx);
      serverPolicy = {
        headRevisionId: revision.revisionId,
        contentDigest: revision.contentDigest,
        origin: revision.origin,
        document: revision.document,
        shippedDefaultsApply:
          revision.origin === 'shipped-defaults' && revision.document.statements.length === 0,
        writes,
        installationAuditId,
      };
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
      ...(queriedTokenIds.length > 0 ? { queriedTokenIds } : {}),
    },
    visibleWorkspaces,
    ...(serverPolicy !== undefined ? { serverPolicy } : {}),
  };
}

export interface WorkspaceMembershipWithPolicy extends WorkspaceMembershipSnapshot {
  readonly workspacePolicyHeadId?: string | undefined;
  readonly workspacePolicy?: PolicyDocumentV1 | undefined;
}

function readWorkspaceMembershipInTx(
  tx: StorageReadTx,
  input: WorkspaceMembershipReadInput
): WorkspaceMembershipWithPolicy {
  const { selection, workspaceId } = input;
  let workspacePolicy: PolicyDocumentV1 | undefined;
  const workspacePolicyAuthorIds: string[] = [];
  const wsPolicyHeadId = readPolicyHeadIdInTx(tx, { kind: 'workspace', workspaceId });
  if (wsPolicyHeadId) {
    const wsRevision = readAuthorityRevisionInTx(
      tx,
      { kind: 'workspace', workspaceId },
      wsPolicyHeadId,
      input.compareDecision === true
    );
    if (wsRevision === null) {
      throw new StorageOperationRefusalError('recovery_required', {
        owner: 'Policy',
        check: 'workspace-membership-policy-missing',
        stage: 'load',
      });
    }
    if (wsRevision) {
      getCachedCompiledPolicyDocument(
        'workspace',
        wsRevision.documentSchemaVersion,
        wsRevision.contentDigest,
        wsRevision.document
      );
      workspacePolicy = wsRevision.document;
      for (const statement of wsRevision.document.statements) {
        if (statement.state !== 'inactive' && statement.author.kind === 'human') {
          workspacePolicyAuthorIds.push(statement.author.id);
        }
      }
    }
  }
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
        MAX_MEMBERSHIP_LIST_ROWS + 1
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
      params.push(MAX_MEMBERSHIP_LIST_ROWS + 1);
      invitations = tx.all<WorkspaceInvitationRowData>(
        `SELECT * FROM workspace_invitations
         WHERE workspace_id = ? AND (${ors.join(' OR ')})
         ORDER BY created_at DESC, invitation_id DESC
         LIMIT ?`,
        ...params
      );
    }
    if (invitations.length > MAX_MEMBERSHIP_LIST_ROWS) {
      throw new Error('Workspace invitation list exceeds its limit.');
    }
  }

  const inviterUserId = selection.invitationId
    ? invitations.find((row) => row.invitation_id === selection.invitationId)?.inviter_user_id
    : selection.codeDigest
      ? invitations.find((row) => row.code_digest === selection.codeDigest)?.inviter_user_id
      : undefined;

  const userIds = [
    ...new Set([
      ...(selection.memberUserIds ?? []),
      ...(inviterUserId ? [inviterUserId] : []),
      ...workspacePolicyAuthorIds,
    ]),
  ];

  let members: WorkspaceMemberRowData[] = [];
  if (selection.listMembers) {
    members = tx.all<WorkspaceMemberRowData>(
      `SELECT * FROM workspace_members
       WHERE workspace_id = ?
       ORDER BY user_id ASC
       LIMIT ?`,
      workspaceId,
      MAX_MEMBERSHIP_LIST_ROWS + 1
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
      MAX_MEMBERSHIP_LIST_ROWS + 1
    );
  }
  if (members.length > MAX_MEMBERSHIP_LIST_ROWS) {
    throw new Error('Workspace member list exceeds its limit.');
  }

  return {
    dataRoot: input.dataRoot,
    workspaceId,
    generation: input.generation,
    members,
    invitations,
    ...(workspacePolicy !== undefined && wsPolicyHeadId
      ? { workspacePolicy, workspacePolicyHeadId: wsPolicyHeadId }
      : {}),
  };
}

// ============================================================================
// Input schemas & types for registered Identity storage operations
// ============================================================================

const EmptyInputSchema = z.object({}).strict();
type EmptyInput = z.infer<typeof EmptyInputSchema>;

const UserIdInputSchema = z.object({ userId: z.string().min(1) }).strict();
type UserIdInput = z.infer<typeof UserIdInputSchema>;

const LookupUserInputSchema = z
  .object({
    selector: z.union([
      z.object({ targetUserId: z.string().min(1) }).strict(),
      z.object({ email: z.string().min(1) }).strict(),
      z.object({ displayName: z.string().min(1) }).strict(),
    ]),
  })
  .strict();
type LookupUserInput = z.infer<typeof LookupUserInputSchema>;

const BootstrapPrecheckInputSchema = z
  .object({
    bootstrapHash: ControlAccessTokenVerificationSchema.shape.expectedHash,
    tokenExpiresAt: z.string().min(1),
    now: z.string().max(64).optional(),
  })
  .strict();
type BootstrapPrecheckInput = z.infer<typeof BootstrapPrecheckInputSchema>;

const TokenVerifyInputSchema = z
  .object({
    expectedHash: ControlAccessTokenVerificationSchema.shape.expectedHash,
    now: z.string().max(64).optional(),
    channel: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
  })
  .strict();
type TokenVerifyInput = z.infer<typeof TokenVerifyInputSchema>;

const SessionAdminResolveInputSchema = z
  .object({
    ownerUserId: z.string().min(1),
    now: z.string().max(64).optional(),
  })
  .strict();
type SessionAdminResolveInput = z.infer<typeof SessionAdminResolveInputSchema>;

const CredentialSnapshotInputSchema = z
  .object({
    actor: ControlCoreSharingActorSchema,
    serverMode: z.boolean(),
    delivery: z.string().optional(),
    now: z.string().max(64).optional(),
    serverPolicy: PolicyDocumentV1Schema.optional(),
    serverPolicyUnavailable: z.boolean().optional(),
  })
  .strict();
type CredentialSnapshotInput = z.infer<typeof CredentialSnapshotInputSchema>;

const TokenLifecycleOpInputSchema = z
  .object({
    input: ControlAccessTokenLifecycleSchema,
    verifiedOwnerWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
    serverPolicy: PolicyDocumentV1Schema.optional(),
  })
  .strict();
type TokenLifecycleOpInput = z.infer<typeof TokenLifecycleOpInputSchema>;

const TokenDefaultAdminSetInputSchema = z
  .object({
    ownerUserId: UserIdSchema,
    tokenId: AccessTokenIdSchema,
    now: z.string().max(64).optional(),
  })
  .strict();
type TokenDefaultAdminSetInput = z.infer<typeof TokenDefaultAdminSetInputSchema>;

const TokenGetInputSchema = z.object({ tokenId: z.string().min(1) }).strict();
type TokenGetInput = z.infer<typeof TokenGetInputSchema>;

const SessionExistsInputSchema = z
  .object({ sessionId: z.string().min(1), userId: z.string().min(1) })
  .strict();
type SessionExistsInput = z.infer<typeof SessionExistsInputSchema>;

const UserDisableOpInputSchema = z
  .object({
    actor: ControlCoreSharingActorSchema,
    targetUserId: UserIdSchema,
    requestId: RequestIdSchema,
    serverMode: z.boolean().optional(),
    serverPolicy: PolicyDocumentV1Schema.optional(),
  })
  .strict();
type UserDisableOpInput = z.infer<typeof UserDisableOpInputSchema>;

/** Active people with an active owned personal Workspace, usable in this deployment mode. */
function listActivePolicyCapableCandidatesInTx(
  tx: StorageReadTx,
  serverMode: boolean
): readonly {
  readonly userId: string;
  readonly kind: string;
  readonly personalWorkspaceId: string;
}[] {
  const rows = tx.all<{
    userId: string;
    kind: string;
    personalWorkspaceId: string;
  }>(
    `SELECT u.id AS userId, u.kind, u.personal_workspace_id AS personalWorkspaceId
     FROM users u
     JOIN workspace_registry w ON w.workspace_id = u.personal_workspace_id
     WHERE u.status = 'active'
       AND u.kind IN ('local', 'human')
       AND w.status = 'active'
       AND w.lifecycle_state = 'active'
       AND w.owner_user_id = u.id
     ORDER BY u.id ASC`
  );
  return serverMode ? rows.filter((row) => row.kind === 'human') : rows;
}

const WorkspaceAuthorityActorSchema = z
  .object({
    kind: z.enum(['local', 'session', 'token']),
    userId: z.string().min(1),
    sessionId: z.string().optional(),
    tokenId: z.string().optional(),
    tokenScope: z.string().optional(),
    tokenWorkspaceIds: z.array(z.string()).readonly().optional(),
    adminTokenId: z.string().optional(),
  })
  .strict();

const BootstrapAuthorityReadInputSchema = z
  .object({
    actor: ControlCoreSharingActorSchema,
  })
  .strict();
type BootstrapAuthorityReadInput = z.infer<typeof BootstrapAuthorityReadInputSchema>;

const CoreAuthorityReadInputSchema = z
  .object({
    dataRoot: z.string().min(1),
    mode: z.enum(['none', 'workspace', 'all']),
    targetWorkspaceId: WorkspaceIdSchema.optional(),
    selfProtection: z.literal(true).optional(),
    actor: WorkspaceAuthorityActorSchema.optional(),
    extraUserIds: z.array(z.string().min(1)).readonly().optional(),
    extraTokenIds: z.array(z.string().min(1)).readonly().optional(),
    includeAdminTokensForUserIds: z.array(z.string().min(1)).readonly().optional(),
  })
  .strict();
type CoreAuthorityReadInput = z.infer<typeof CoreAuthorityReadInputSchema>;

/** The identities selected by the admitted inbox read. No credential enters the request. */
export const InboxAuthorityReadSchema = ChannelTokensQuerySchema.extend({
  tokenId: AccessTokenIdSchema,
  workspaceId: WorkspaceIdSchema,
  extraUserIds: CoreAuthorityReadInputSchema.shape.extraUserIds,
  includeAdminTokensForUserIds: CoreAuthorityReadInputSchema.shape.includeAdminTokensForUserIds,
});

/** Read the same facts as Workspace admission, together with the pending request in this worker turn. */
export function readInboxAuthorityInTx(
  ctx: StorageReadContext,
  input: z.infer<typeof InboxAuthorityReadSchema>
) {
  const { dataRoot, coreTx, generation } = ctx;
  if (!dataRoot || !coreTx || !generation)
    throw new StorageOperationRefusalError('recovery_required');
  const { owner, channel, tokenId, workspaceId, extraUserIds, includeAdminTokensForUserIds } =
    input;
  const { authority } = readCoreAuthorityInTx(coreTx, {
    dataRoot,
    mode: 'workspace',
    targetWorkspaceId: workspaceId,
    actor: { kind: 'token', userId: owner, tokenId },
    extraUserIds,
    includeAdminTokensForUserIds,
  });
  const current = authority.workspaces[workspaceId];
  if (
    current?.generation !== generation ||
    current.status !== 'active' ||
    current.lifecycleState !== 'active' ||
    current.deleteAfter ||
    !authority.users[owner]?.active
  )
    return null;
  const membership = readWorkspaceMembershipInTx(ctx.tx, {
    dataRoot,
    workspaceId,
    generation,
    selection: { memberUserIds: Object.keys(authority.users) },
  });
  return {
    authority,
    snapshots: [membership],
    tokens: listChannelTokensInTx(coreTx, { owner, channel }),
  };
}

const WorkspaceMembershipSelectionSchema = z
  .object({
    memberUserIds: z.array(z.string()).readonly().optional(),
    inviteeUserId: z.string().optional(),
    invitationId: z.string().optional(),
    codeDigest: z.string().optional(),
    listMembers: z.boolean().optional(),
    listInvitations: z.boolean().optional(),
  })
  .strict();

const WorkspaceMembershipReadInputSchema = z
  .object({
    dataRoot: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    generation: z.number().int().positive(),
    selection: WorkspaceMembershipSelectionSchema,
    compareDecision: z.literal(true).optional(),
  })
  .strict();
type WorkspaceMembershipReadInput = z.infer<typeof WorkspaceMembershipReadInputSchema>;

const DAY_MS = 86_400_000;
const LONG_LIVED_TOKEN_THRESHOLD_MS = 90 * DAY_MS;
const EXPIRING_SOON_TOKEN_WINDOW_MS = 14 * DAY_MS;

const AuthSecurityPostureReadInputSchema = z
  .object({ serverMode: z.boolean(), now: z.string().max(64).optional() })
  .strict();
type AuthSecurityPostureReadInput = z.infer<typeof AuthSecurityPostureReadInputSchema>;

/** Redacted auth-owned security posture counts read inside one Core transaction. */
export interface AuthSecurityPostureSummary {
  readonly bootstrapState: 'not-applicable' | 'complete' | 'pending' | 'expired' | 'missing';
  readonly bootstrapExpiresAt: string | null;
  readonly pendingRegistrationInviteCount: number;
  readonly activeUserCount: number;
  readonly accessTokens: {
    readonly usableCount: number;
    readonly usableAdminCount: number;
    readonly longLivedCount: number;
    readonly longLivedAdminCount: number;
    readonly expiringSoonCount: number;
    readonly longestLifetimeDays: number | null;
  };
  readonly activeSessionCount: number;
}

/** Redacted NanoHost transport-token lifetime posture summary. */
export interface NanoHostTokenPostureSummary {
  readonly usableCount: number;
  readonly longLivedCount: number;
  readonly expiringSoonCount: number;
  readonly longestLifetimeDays: number | null;
}

function summarizeUsableTokenLifetimes<
  T extends { readonly issuedAt: string; readonly expiresAt: string },
>(
  tokens: readonly T[],
  now: Date,
  isUsable: (token: T) => boolean,
  isAdmin?: (token: T) => boolean
): NanoHostTokenPostureSummary & {
  readonly usableAdminCount: number;
  readonly longLivedAdminCount: number;
} {
  const nowMs = now.getTime();
  let usableCount = 0;
  let usableAdminCount = 0;
  let longLivedCount = 0;
  let longLivedAdminCount = 0;
  let expiringSoonCount = 0;
  let longestMs: number | null = null;
  for (const token of tokens) {
    if (!isUsable(token)) continue;
    const admin = isAdmin?.(token) ?? false;
    usableCount += 1;
    if (admin) usableAdminCount += 1;
    const issuedMs = Date.parse(token.issuedAt);
    const expiresMs = Date.parse(token.expiresAt);
    if (Number.isFinite(issuedMs) && Number.isFinite(expiresMs) && expiresMs >= issuedMs) {
      const lifetime = expiresMs - issuedMs;
      if (longestMs === null || lifetime > longestMs) longestMs = lifetime;
      if (lifetime > LONG_LIVED_TOKEN_THRESHOLD_MS) {
        longLivedCount += 1;
        if (admin) longLivedAdminCount += 1;
      }
    }
    const remaining = expiresMs - nowMs;
    if (Number.isFinite(remaining) && remaining <= EXPIRING_SOON_TOKEN_WINDOW_MS)
      expiringSoonCount += 1;
  }
  return {
    usableCount,
    usableAdminCount,
    longLivedCount,
    longLivedAdminCount,
    expiringSoonCount,
    longestLifetimeDays: longestMs === null ? null : Math.floor(longestMs / DAY_MS),
  };
}

/** Summarizes usable NanoHost transport tokens by total lifetime (>90d) and remaining expiry (<=14d). */
export function summarizeNanoHostTokensPosture(
  tokens: readonly (NanoHostTransportTokenUsabilityInput & { readonly issuedAt: string })[],
  now = new Date()
): NanoHostTokenPostureSummary {
  const { usableCount, longLivedCount, expiringSoonCount, longestLifetimeDays } =
    summarizeUsableTokenLifetimes(
      tokens,
      now,
      (token) => evaluateNanoHostTransportTokenUsability(token, now).usable
    );
  return { usableCount, longLivedCount, expiringSoonCount, longestLifetimeDays };
}

function readAuthSecurityPostureInTx(
  tx: StorageReadTx,
  input: AuthSecurityPostureReadInput
): AuthSecurityPostureSummary {
  const now = input.now ? new Date(input.now) : new Date();
  const nowMs = now.getTime();
  let bootstrapState: AuthSecurityPostureSummary['bootstrapState'] = 'not-applicable';
  let bootstrapExpiresAt: string | null = null;
  if (input.serverMode) {
    const setting = readBootstrapSettingInTx(tx);
    if (!setting) bootstrapState = 'missing';
    else if (setting.consumedAt) bootstrapState = 'complete';
    else if (Date.parse(setting.expiresAt) > nowMs) {
      bootstrapState = 'pending';
      bootstrapExpiresAt = setting.expiresAt;
    } else bootstrapState = 'expired';
  }
  const activeUserCount =
    tx.get<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE status = 'active'")
      ?.count ?? 0;
  const pendingRegistrationInviteCount =
    tx.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM verification WHERE identifier LIKE 'registration:%' AND expires_at > ?",
      nowMs
    )?.count ?? 0;
  const activeSessionCount =
    tx.get<{ count: number }>('SELECT COUNT(*) AS count FROM session WHERE expires_at > ?', nowMs)
      ?.count ?? 0;
  const accessTokens = summarizeUsableTokenLifetimes(
    listActiveNonRunOpenKitAccessTokenRecordsInTx(tx),
    now,
    (token) => evaluateOpenKitAccessTokenUsability(token, now).usable,
    (token) => token.scope === 'server-admin'
  );
  return {
    bootstrapState,
    bootstrapExpiresAt,
    pendingRegistrationInviteCount,
    activeUserCount,
    accessTokens,
    activeSessionCount,
  };
}

/** Credential snapshot projected inside one off-Main Core read transaction. */
export interface CredentialSnapshot {
  readonly administrator: boolean;
  readonly canManageOperationsDelegation: boolean;
  readonly tokens: readonly {
    readonly record: OpenKitAccessTokenRecord;
    readonly canGrantDelegation: boolean;
    readonly canRevokeDelegation: boolean;
  }[];
  readonly sessions: readonly {
    readonly id: string;
    readonly issuedAt: number;
    readonly expiresAt: number;
  }[];
}

// ============================================================================
// Sealed Identity storage operation bundle (registered in storage-worker-entry.ts)
// ============================================================================

/** The Token that a lifecycle answer reports. A rotation answers for the Token that was rotated. */
function tokenLifecycleResultKey(result: ControlAccessTokenLifecycleResult): string | null {
  switch (result.kind) {
    case 'denied':
      return null;
    case 'delegation':
      return result.tokenId;
    case 'rotate':
      return result.value?.rotatedRecord.tokenId ?? null;
    default:
      return result.record?.tokenId ?? null;
  }
}

export const identityStorageOperations = defineOwnerStorageOperations('Identity', {
  localIdentityEnsure: {
    kind: 'write',
    op: 'identity.local.ensure',
    families: ['core'],
    validateInput: (payload: unknown): ControlLocalIdentity =>
      ControlLocalIdentitySchema.parse(payload),
    bindSubject: (_payload: ControlLocalIdentity) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ControlLocalIdentity) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => ControlLocalIdentityResultSchema.parse(value),
    answer: {
      // There is one local User. Its id is decided here on the first start, so the request cannot name it.
      requested: () => 'local-user',
      key: () => 'local-user',
      project: (tx: StorageReadTx): string => readLocalUserIdInTx(tx),
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ControlLocalIdentity): string =>
      ensureLocalUserInTx(ctx.tx, payload),
  },

  localIdentityRead: {
    kind: 'read',
    op: 'identity.local.read',
    families: ['core'],
    validateInput: (payload: unknown): EmptyInput => EmptyInputSchema.parse(payload),
    bindSubject: (_payload: EmptyInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: EmptyInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => ControlLocalIdentityResultSchema.parse(value),
    handler: (ctx: StorageReadContext, _payload: EmptyInput): string => readLocalUserIdInTx(ctx.tx),
  },

  userActiveRead: {
    kind: 'read',
    op: 'identity.user.active',
    families: ['core'],
    validateInput: (payload: unknown): UserIdInput => UserIdInputSchema.parse(payload),
    bindSubject: (_payload: UserIdInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: UserIdInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageReadContext, payload: UserIdInput): boolean =>
      isCanonicalUserActiveInTx(ctx.tx, payload.userId),
  },

  userLookupRead: {
    kind: 'read',
    op: 'identity.user.lookup',
    families: ['core'],
    validateInput: (payload: unknown): LookupUserInput => LookupUserInputSchema.parse(payload),
    bindSubject: (_payload: LookupUserInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: LookupUserInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as ReturnType<typeof lookupCanonicalUserInTx>,
    handler: (
      ctx: StorageReadContext,
      payload: LookupUserInput
    ): ReturnType<typeof lookupCanonicalUserInTx> =>
      lookupCanonicalUserInTx(ctx.tx, payload.selector as CanonicalUserLookupSelector),
  },

  signInFactsRead: {
    kind: 'read',
    op: 'identity.user.sign-in-facts',
    families: ['core'],
    validateInput: (payload: unknown): LookupUserInput => LookupUserInputSchema.parse(payload),
    bindSubject: (_payload: LookupUserInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: LookupUserInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as SignInFacts,
    handler: (ctx: StorageReadContext, payload: LookupUserInput): SignInFacts =>
      readSignInFactsInTx(ctx.tx, payload.selector as CanonicalUserLookupSelector),
  },

  bootstrapStatusRead: {
    kind: 'read',
    op: 'identity.bootstrap.status',
    families: ['core'],
    validateInput: (payload: unknown): EmptyInput => EmptyInputSchema.parse(payload),
    bindSubject: (_payload: EmptyInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: EmptyInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageReadContext, _payload: EmptyInput): boolean =>
      isServerBootstrapCompleteInTx(ctx.tx),
  },

  bootstrapAuthorityRead: {
    kind: 'read',
    op: 'identity.bootstrap.authority',
    families: ['core'],
    validateInput: (payload: unknown): BootstrapAuthorityReadInput =>
      BootstrapAuthorityReadInputSchema.parse(payload),
    bindSubject: (_payload: BootstrapAuthorityReadInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: BootstrapAuthorityReadInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) =>
      z.object({ owner: z.boolean(), bootstrap: z.boolean() }).strict().parse(value),
    handler: (
      ctx: StorageReadContext,
      payload: BootstrapAuthorityReadInput
    ): { owner: boolean; bootstrap: boolean } =>
      readBootstrapAuthorityInTx(ctx.tx, presentControlFacts(payload.actor)),
  },

  bootstrapPrecheckRead: {
    kind: 'read',
    op: 'identity.bootstrap.precheck',
    families: ['core'],
    validateInput: (payload: unknown): BootstrapPrecheckInput =>
      BootstrapPrecheckInputSchema.parse(payload),
    bindSubject: (_payload: BootstrapPrecheckInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: BootstrapPrecheckInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) =>
      z.enum(['ready', 'admin_expiry', 'invalid', 'unavailable']).parse(value),
    handler: (
      ctx: StorageReadContext,
      payload: BootstrapPrecheckInput
    ): 'ready' | 'admin_expiry' | 'invalid' | 'unavailable' =>
      precheckBootstrapTokenInTx(ctx.tx, payload),
  },

  bootstrapEnsure: {
    kind: 'write',
    op: 'identity.bootstrap.ensure',
    families: ['core'],
    validateInput: (payload: unknown): ControlBootstrapEnsure =>
      ControlBootstrapEnsureSchema.parse(payload),
    bindSubject: (_payload: ControlBootstrapEnsure) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ControlBootstrapEnsure) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => ControlBootstrapEnsureResultSchema.parse(value),
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ControlBootstrapEnsure) =>
      ensureServerBootstrapTokenInTx(ctx.tx, payload),
  },

  bootstrapConsume: {
    kind: 'write',
    op: 'identity.bootstrap.consume',
    families: ['core'],
    validateInput: (payload: unknown): ControlBootstrapConsume =>
      ControlBootstrapConsumeSchema.parse(payload),
    bindSubject: (_payload: ControlBootstrapConsume) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ControlBootstrapConsume) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => ControlBootstrapConsumeResultSchema.parse(value),
    answer: {
      requested: (_ctx: StorageReadContext, payload: ControlBootstrapConsume) =>
        payload.administrator.tokenId,
      key: (result: ControlBootstrapConsumeResult) =>
        result.status === 'consumed' ? result.record.tokenId : null,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ControlBootstrapConsume) =>
      consumeServerBootstrapTokenInTx(ctx.tx, payload),
  },

  tokenVerify: {
    kind: 'write',
    op: 'identity.token.verify',
    families: ['core'],
    validateInput: (payload: unknown): TokenVerifyInput => TokenVerifyInputSchema.parse(payload),
    bindSubject: (_payload: TokenVerifyInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: TokenVerifyInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as VerifiedOpenKitAccessTokenRecord | null,
    answer: {
      requested: (ctx: StorageReadContext, payload: TokenVerifyInput) =>
        ctx.tx.get<{ readonly token_id: string }>(
          'SELECT token_id FROM openkit_access_tokens WHERE token_hash = ?',
          payload.expectedHash
        )?.token_id ?? null,
      key: (record: VerifiedOpenKitAccessTokenRecord | null) => record?.tokenId ?? null,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: TokenVerifyInput
    ): VerifiedOpenKitAccessTokenRecord | null =>
      verifyAndRecordOpenKitAccessTokenUseInTx(ctx.tx, payload),
  },

  tokenGetRead: {
    kind: 'read',
    op: 'identity.token.get',
    families: ['core'],
    validateInput: (payload: unknown): TokenGetInput => TokenGetInputSchema.parse(payload),
    bindSubject: (_payload: TokenGetInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: TokenGetInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as OpenKitAccessTokenRecord | null,
    handler: (ctx: StorageReadContext, payload: TokenGetInput): OpenKitAccessTokenRecord | null =>
      getOpenKitAccessTokenRecordInTx(ctx.tx, payload.tokenId),
  },

  tokenSessionAdminResolveRead: {
    kind: 'read',
    op: 'identity.token.session-admin-resolve',
    families: ['core'],
    validateInput: (payload: unknown): SessionAdminResolveInput =>
      SessionAdminResolveInputSchema.parse(payload),
    bindSubject: (_payload: SessionAdminResolveInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: SessionAdminResolveInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => z.string().nullable().parse(value),
    handler: (ctx: StorageReadContext, payload: SessionAdminResolveInput): string | null =>
      resolveSessionDeploymentAdminTokenIdInTx(
        ctx.tx,
        payload.ownerUserId,
        payload.now ? new Date(payload.now) : new Date()
      ),
  },

  usableDeploymentAdminsRead: {
    kind: 'read',
    op: 'identity.usable-deployment-admins',
    families: ['core'],
    validateInput: (
      payload: unknown
    ): { readonly serverMode: boolean; readonly now?: string | undefined } =>
      z.object({ serverMode: z.boolean(), now: z.string().optional() }).strict().parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: undefined }),
    validateOutput: (value: unknown) =>
      z
        .array(
          z.object({
            userId: UserIdSchema,
            personalWorkspaceId: WorkspaceIdSchema,
          })
        )
        .parse(value),
    handler: (
      ctx: StorageReadContext,
      payload: { readonly serverMode: boolean; readonly now?: string | undefined }
    ): { readonly userId: string; readonly personalWorkspaceId: string }[] => {
      const now = payload.now ? new Date(payload.now) : new Date();
      // Local users can act only in local mode; an administrator without an active personal Workspace has no administration home.
      return listActivePolicyCapableCandidatesInTx(ctx.tx, payload.serverMode)
        .filter(
          (row) =>
            (!payload.serverMode && row.kind === 'local') ||
            resolveSessionDeploymentAdminTokenIdInTx(ctx.tx, row.userId, now) !== null
        )
        .map(({ userId, personalWorkspaceId }) => ({ userId, personalWorkspaceId }));
    },
  },

  tokenOwnedAdminListRead: {
    kind: 'read',
    op: 'identity.token.owned-admin-list',
    families: ['core'],
    validateInput: (payload: unknown): SessionAdminResolveInput =>
      SessionAdminResolveInputSchema.parse(payload),
    bindSubject: (_payload: SessionAdminResolveInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: SessionAdminResolveInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) =>
      value as { defaultTokenId: string | null; items: OpenKitAccessTokenRecord[] },
    handler: (
      ctx: StorageReadContext,
      payload: SessionAdminResolveInput
    ): { defaultTokenId: string | null; items: OpenKitAccessTokenRecord[] } => {
      const now = payload.now ? new Date(payload.now) : new Date();
      return {
        defaultTokenId: resolveSessionDeploymentAdminTokenIdInTx(ctx.tx, payload.ownerUserId, now),
        items: listOwnedServerAdminTokenRecordsInTx(ctx.tx, payload.ownerUserId),
      };
    },
  },

  credentialSnapshotRead: {
    kind: 'read',
    op: 'identity.credential.snapshot',
    families: ['core'],
    validateInput: (payload: unknown): CredentialSnapshotInput =>
      CredentialSnapshotInputSchema.parse(payload),
    bindSubject: (_payload: CredentialSnapshotInput) => 'core',
    authorize: (ctx: StorageReadContext, payload: CredentialSnapshotInput) => {
      if (!isCanonicalUserActiveInTx(ctx.tx, payload.actor.userId)) {
        return { allowed: false as const, refusal: 'forbidden' as const };
      }
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) => value as CredentialSnapshot,
    handler: (ctx: StorageReadContext, payload: CredentialSnapshotInput): CredentialSnapshot => {
      const now = payload.now ? new Date(payload.now) : new Date();
      const actor = presentControlFacts(payload.actor);
      let administrator =
        payload.serverMode &&
        !payload.serverPolicyUnavailable &&
        isCurrentDeploymentAdministratorInTx(ctx.tx, actor, now);
      if (administrator && payload.serverPolicy) {
        try {
          const allowed =
            evaluateCoreAuthorizationInTx(
              ctx.tx,
              actor,
              { kind: 'server' },
              'api.call',
              false,
              now,
              payload.serverPolicy
            ).effect === 'allow' &&
            evaluateCoreAuthorizationInTx(
              ctx.tx,
              actor,
              { kind: 'user' },
              'api.call',
              false,
              now,
              payload.serverPolicy
            ).effect === 'allow';
          if (!allowed) administrator = false;
        } catch {
          administrator = false;
        }
      }
      const canManageOperationsDelegation =
        administrator &&
        payload.delivery !== 'model' &&
        permitsNativeEntryInTx(
          ctx.tx,
          actor,
          'token.set-delegation',
          {},
          readBootstrapAuthorityInTx(ctx.tx, actor)
        );
      const tokens = listOpenKitAccessTokenRecordsInTx(ctx.tx)
        .filter((record) => administrator || record.ownerUserId === actor.userId)
        .map((record) => ({
          record,
          canGrantDelegation:
            record.scope === 'server-admin' &&
            canManageOperationsDelegation &&
            !record.principalRef &&
            eligibleDelegationTargetInTx(ctx.tx, actor, record, true, now),
          canRevokeDelegation:
            record.scope === 'server-admin' &&
            canManageOperationsDelegation &&
            record.principalRef?.delegation === 'operations' &&
            eligibleDelegationTargetInTx(ctx.tx, actor, record, false, now),
        }));
      const sessions = ctx.tx.all<{ id: string; issuedAt: number; expiresAt: number }>(
        'SELECT id, created_at AS issuedAt, expires_at AS expiresAt FROM session WHERE user_id = ? ORDER BY created_at, id',
        actor.userId
      );
      return {
        administrator,
        canManageOperationsDelegation,
        tokens,
        sessions,
      };
    },
  },

  sessionExistsRead: {
    kind: 'read',
    op: 'identity.session.exists',
    families: ['core'],
    validateInput: (payload: unknown): SessionExistsInput =>
      SessionExistsInputSchema.parse(payload),
    bindSubject: (_payload: SessionExistsInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: SessionExistsInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageReadContext, payload: SessionExistsInput): boolean =>
      ctx.tx.get<{ id: string }>(
        'SELECT id FROM session WHERE id = ? AND user_id = ?',
        payload.sessionId,
        payload.userId
      ) !== undefined,
  },

  tokenLifecycle: {
    kind: 'write',
    op: 'identity.token.lifecycle',
    families: ['core'],
    validateInput: (payload: unknown): TokenLifecycleOpInput =>
      TokenLifecycleOpInputSchema.parse(payload),
    bindSubject: (_payload: TokenLifecycleOpInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: TokenLifecycleOpInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => ControlAccessTokenLifecycleResultSchema.parse(value),
    answer: {
      requested: (_ctx: StorageReadContext, { input }: TokenLifecycleOpInput) =>
        input.kind === 'issue' ? input.token.tokenId : input.tokenId,
      key: tokenLifecycleResultKey,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: TokenLifecycleOpInput) =>
      applyControlAccessTokenLifecycleInTx(ctx.tx, payload.input, {
        now: new Date(ctx.now),
        verifiedOwnerWorkspaceIds: payload.verifiedOwnerWorkspaceIds,
        serverPolicy: payload.serverPolicy,
      }),
  },

  channelTokensRead: {
    kind: 'read',
    op: 'identity.channel-token.list',
    families: ['core'],
    validateInput: (payload: unknown): ChannelTokensQuery =>
      ChannelTokensQuerySchema.parse(payload),
    bindSubject: (_payload: ChannelTokensQuery) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ChannelTokensQuery) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as OpenKitAccessTokenRecord[],
    handler: (ctx: StorageReadContext, payload: ChannelTokensQuery): OpenKitAccessTokenRecord[] =>
      listChannelTokensInTx(ctx.tx, payload),
  },

  channelTokenGrant: {
    kind: 'write',
    op: 'identity.channel-token.grant',
    families: ['core'],
    validateInput: (payload: unknown): ChannelTokenGrant => ChannelTokenGrantSchema.parse(payload),
    bindSubject: (_payload: ChannelTokenGrant) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ChannelTokenGrant) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as OpenKitAccessTokenRecord | null,
    answer: {
      requested: (_ctx: StorageReadContext, { token }: ChannelTokenGrant) => token.tokenId,
      key: (record: OpenKitAccessTokenRecord | null) => record?.tokenId ?? null,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: ChannelTokenGrant
    ): OpenKitAccessTokenRecord | null => grantChannelTokenInTx(ctx.tx, payload, new Date(ctx.now)),
  },

  channelTokensSettle: {
    kind: 'write',
    op: 'identity.channel-token.settle',
    families: ['core'],
    validateInput: (payload: unknown): ChannelTokenSettlement =>
      ChannelTokenSettlementSchema.parse(payload),
    bindSubject: (_payload: ChannelTokenSettlement) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ChannelTokenSettlement) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => z.number().parse(value),
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ChannelTokenSettlement): number =>
      settleChannelTokensInTx(ctx.tx, payload, new Date(ctx.now)),
  },

  tokenDefaultAdminSet: {
    kind: 'write',
    op: 'identity.token.default-admin-set',
    families: ['core'],
    validateInput: (payload: unknown): TokenDefaultAdminSetInput =>
      TokenDefaultAdminSetInputSchema.parse(payload),
    bindSubject: (_payload: TokenDefaultAdminSetInput) => 'core',
    authorize: (ctx: StorageReadContext, payload: TokenDefaultAdminSetInput) => {
      if (!isCanonicalUserActiveInTx(ctx.tx, payload.ownerUserId)) {
        return { allowed: false as const, refusal: 'forbidden' as const };
      }
      return { allowed: true as const, grant: undefined };
    },
    validateOutput: (value: unknown) =>
      value as {
        ownerUserId: string;
        updated: boolean;
        defaultTokenId: string | null;
        items: OpenKitAccessTokenRecord[];
      },
    answer: {
      requested: (_ctx: StorageReadContext, payload: TokenDefaultAdminSetInput) =>
        payload.ownerUserId,
      key: (result: { readonly ownerUserId: string }) => result.ownerUserId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx: StorageWriteContext,
      payload: TokenDefaultAdminSetInput
    ): {
      ownerUserId: string;
      updated: boolean;
      defaultTokenId: string | null;
      items: OpenKitAccessTokenRecord[];
    } => {
      const now = payload.now ? new Date(payload.now) : new Date(ctx.now);
      const updated = setDefaultServerAdminTokenIdInTx(
        ctx.tx,
        payload.ownerUserId,
        payload.tokenId,
        now
      );
      return {
        ownerUserId: payload.ownerUserId,
        updated,
        defaultTokenId: resolveSessionDeploymentAdminTokenIdInTx(ctx.tx, payload.ownerUserId, now),
        items: listOwnedServerAdminTokenRecordsInTx(ctx.tx, payload.ownerUserId),
      };
    },
  },

  betterAuthRead: {
    kind: 'read',
    op: 'identity.better-auth.read',
    families: ['core'],
    validateInput: (payload: unknown): BetterAuthReadQuery =>
      BetterAuthReadQuerySchema.parse(payload),
    bindSubject: (_payload: BetterAuthReadQuery) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: BetterAuthReadQuery) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as ReturnType<typeof readBetterAuthInTx>,
    handler: (
      ctx: StorageReadContext,
      payload: BetterAuthReadQuery
    ): ReturnType<typeof readBetterAuthInTx> => readBetterAuthInTx(ctx.tx, payload),
  },

  betterAuthWrite: {
    kind: 'write',
    op: 'identity.better-auth.write',
    families: ['core'],
    validateInput: (payload: unknown): ControlBetterAuthInput =>
      ControlBetterAuthInputSchema.parse(payload),
    bindSubject: (_payload: ControlBetterAuthInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ControlBetterAuthInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => {
      const outcome = value as BetterAuthTxOutcome;
      if (outcome.ok) {
        ControlBetterAuthResultSchema.parse(outcome.result);
      }
      return outcome;
    },
    answer: {
      requested: (_ctx: StorageReadContext, payload: ControlBetterAuthInput) =>
        betterAuthRequestedKey(payload),
      key: (outcome: BetterAuthTxOutcome, payload: ControlBetterAuthInput) =>
        outcome.ok ? betterAuthResultKey(outcome.result, payload) : null,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ControlBetterAuthInput): BetterAuthTxOutcome =>
      applyControlBetterAuthInTx(ctx.tx, payload, new Date(ctx.now)),
  },

  userDisable: {
    kind: 'write',
    op: 'identity.user.disable',
    families: ['core'],
    validateInput: (payload: unknown): UserDisableOpInput =>
      UserDisableOpInputSchema.parse(payload),
    bindSubject: (_payload: UserDisableOpInput) => 'core',
    authorize: (ctx: StorageReadContext, payload: UserDisableOpInput) => {
      const actor = presentControlFacts(payload.actor);
      if (!isCurrentDeploymentAdministratorInTx(ctx.tx, actor)) {
        return { allowed: false as const, refusal: 'forbidden' as const };
      }
      return { allowed: true as const, grant: { actorId: actor.userId } };
    },
    validateOutput: (value: unknown) => value as DisabledCanonicalUser,
    answer: {
      requested: (_ctx: StorageReadContext, payload: UserDisableOpInput) => payload.targetUserId,
      key: (user: DisabledCanonicalUser) => user.userId,
      project: (tx: StorageReadTx, payload: UserDisableOpInput): DisabledCanonicalUser =>
        requireDisabledUserInTx(tx, payload.targetUserId),
    },
    receipt: {
      mode: 'required',
      commandName: 'user.disable',
      keyFromInput: (payload: UserDisableOpInput) => ({
        requestId: payload.requestId,
        scope: {
          coreId: 'server',
          actorId: payload.actor.userId,
          targetUserId: payload.targetUserId,
        },
        semanticInput: { requestId: payload.requestId, targetUserId: payload.targetUserId },
        responseKind: 'user',
        responseId: payload.targetUserId,
      }),
      authorizeReplay: (ctx: StorageReadContext, payload: UserDisableOpInput) => {
        const actor = presentControlFacts(payload.actor);
        if (!isCurrentDeploymentAdministratorInTx(ctx.tx, actor)) {
          return { allowed: false as const, refusal: 'forbidden' as const };
        }
        return { allowed: true as const, grant: { actorId: actor.userId } };
      },
      checkPriorEffectOnMiss: (tx: StorageReadTx, payload: UserDisableOpInput): EarlierRequest => {
        checkPriorUserDisableAuditInTx(tx, {
          actorId: payload.actor.userId,
          requestId: payload.requestId,
          targetUserId: payload.targetUserId,
        });

        return 'never-happened';
      },
    },
    handler: (
      ctx: StorageWriteContext,
      payload: UserDisableOpInput,
      grant: { readonly actorId: string }
    ): DisabledCanonicalUser => {
      // While a Server Policy user prohibition is active, disabling the last active person who
      // could change Policy (once given an administrator credential) would lock Policy permanently.
      if (payload.serverPolicy?.statements.some(isServerUserProhibitionStatement)) {
        const serverPolicy = { document: payload.serverPolicy, now: Date.parse(ctx.now) };
        const candidates = listActivePolicyCapableCandidatesInTx(
          ctx.tx,
          payload.serverMode ?? true
        );
        const target = candidates.find((entry) => entry.userId === payload.targetUserId);
        if (
          target &&
          canPersonChangePolicy({ ...target, serverPolicy }) &&
          !candidates.some(
            (other) =>
              other.userId !== payload.targetUserId &&
              canPersonChangePolicy({ ...other, serverPolicy })
          )
        ) {
          throw new StorageOperationRefusalError('policy_no_administrator_left', {
            owner: 'Identity',
            check: 'lastPolicyChangerInTx',
            stage: 'write',
          });
        }
      }
      return applyUserDisableInTx(ctx.tx, {
        actorId: grant.actorId,
        requestId: payload.requestId,
        targetUserId: payload.targetUserId,
        now: new Date(ctx.now),
      });
    },
  },

  adminRecovery: {
    kind: 'write',
    op: 'identity.admin-recovery',
    families: ['core'],
    validateInput: (payload: unknown): ControlAdminRecoveryInput =>
      ControlAdminRecoveryInputSchema.parse(payload),
    bindSubject: (_payload: ControlAdminRecoveryInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: ControlAdminRecoveryInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) =>
      z.strictObject({ tokenId: z.string(), auditEventId: z.string().min(1) }).parse(value),
    answer: {
      requested: (_ctx: StorageReadContext, payload: ControlAdminRecoveryInput) => payload.tokenId,
      key: (result: { readonly tokenId: string }) => result.tokenId,
    },
    receipt: { mode: 'none' },
    handler: (ctx: StorageWriteContext, payload: ControlAdminRecoveryInput) => ({
      tokenId: payload.tokenId,
      auditEventId: applyControlAdminRecoveryInTx(ctx.tx, payload),
    }),
  },

  coreAuthorityRead: {
    kind: 'read',
    op: 'identity.authority.core-read',
    families: ['core'],
    validateInput: (payload: unknown): CoreAuthorityReadInput =>
      CoreAuthorityReadInputSchema.parse(payload),
    bindSubject: (_payload: CoreAuthorityReadInput) => 'core',
    authorize: (_ctx: StorageReadContext, _payload: CoreAuthorityReadInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as CoreAuthorityReadResult,
    handler: (ctx: StorageReadContext, payload: CoreAuthorityReadInput): CoreAuthorityReadResult =>
      readCoreAuthorityInTx(ctx.tx, payload),
  },

  workspaceMembershipRead: {
    kind: 'read',
    op: 'identity.membership.workspace-read',
    families: ['workspace'],
    validateInput: (payload: unknown): WorkspaceMembershipReadInput =>
      WorkspaceMembershipReadInputSchema.parse(payload),
    bindSubject: (payload: WorkspaceMembershipReadInput) => `workspace:${payload.workspaceId}`,
    authorize: (_ctx: StorageReadContext, _payload: WorkspaceMembershipReadInput) => ({
      allowed: true as const,
      grant: undefined,
    }),
    validateOutput: (value: unknown) => value as WorkspaceMembershipSnapshot,
    handler: (
      ctx: StorageReadContext,
      payload: WorkspaceMembershipReadInput
    ): WorkspaceMembershipSnapshot => readWorkspaceMembershipInTx(ctx.tx, payload),
  },

  authSecurityPostureRead: {
    kind: 'read',
    op: 'identity.security-posture.read',
    families: ['core'],
    validateInput: (payload: unknown): AuthSecurityPostureReadInput =>
      AuthSecurityPostureReadInputSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: () => ({ allowed: true as const, grant: undefined }),
    validateOutput: (value: unknown) => value as AuthSecurityPostureSummary,
    handler: (
      ctx: StorageReadContext,
      payload: AuthSecurityPostureReadInput
    ): AuthSecurityPostureSummary => readAuthSecurityPostureInTx(ctx.tx, payload),
  },
});

export const identityStorageOps = identityStorageOperations.ops;

// ============================================================================
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ============================================================================

/** Canonical target descriptor for the Core SQLite database at `dataRoot`. */
export function coreStorageTarget(dataRoot: string): StorageDbTarget<'core'> {
  return coreTarget(dataRoot);
}

/** Canonical generation-pinned target descriptor for one Workspace SQLite database file. */
export function workspaceIdentityTarget(
  dataRoot: string,
  workspaceId: string,
  generation: number
): StorageDbTarget<'workspace'> {
  return {
    dbKey: `workspace:${workspaceId}`,
    dbPath: workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      generation
    ),
    scope: 'workspace',
    generation,
  };
}

export async function ensureLocalUserOffMain(
  dataRoot: string,
  input: ControlLocalIdentity
): Promise<string> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.localIdentityEnsure,
    input
  );
  return value;
}

export async function isCanonicalUserActiveOffMain(
  dataRoot: string,
  userId: string
): Promise<boolean> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.userActiveRead,
    { userId }
  );
}

export async function lookupCanonicalUserOffMain(
  dataRoot: string,
  selector: CanonicalUserLookupSelector
) {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.userLookupRead,
    { selector }
  );
}

/** Reads what the store knows about why one person can or cannot sign in. */
export async function readSignInFactsOffMain(
  dataRoot: string,
  selector: CanonicalUserLookupSelector
): Promise<SignInFacts> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.signInFactsRead,
    { selector }
  );
}

/** Looks up safe display names for active canonical human users once per unique user ID. */
export async function lookupActiveDisplayNamesOffMain(
  dataRoot: string,
  userIds: Iterable<string>
): Promise<ReadonlyMap<string, string | null>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();
  const entries = await Promise.all(
    unique.map(async (userId) => {
      const user = await lookupCanonicalUserOffMain(dataRoot, { targetUserId: userId });
      return [userId, activeUserDisplayName(user, userId)] as const;
    })
  );
  return new Map(entries);
}

export async function isServerBootstrapCompleteOffMain(dataRoot: string): Promise<boolean> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.bootstrapStatusRead,
    {}
  );
}

export async function precheckBootstrapTokenOffMain(
  dataRoot: string,
  input: BootstrapPrecheckInput
): Promise<'ready' | 'admin_expiry' | 'invalid' | 'unavailable'> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.bootstrapPrecheckRead,
    input
  );
}

export async function ensureServerBootstrapTokenOffMain(
  dataRoot: string,
  input: ControlBootstrapEnsure
) {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.bootstrapEnsure,
    input
  );
  return value;
}

export async function consumeServerBootstrapTokenOffMain(
  dataRoot: string,
  input: ControlBootstrapConsume
) {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.bootstrapConsume,
    input
  );
  return value;
}

export async function verifyOpenKitAccessTokenOffMain(
  dataRoot: string,
  input: TokenVerifyInput
): Promise<VerifiedOpenKitAccessTokenRecord | null> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.tokenVerify,
    input
  );
  return value;
}

export async function getOpenKitAccessTokenRecordOffMain(
  dataRoot: string,
  tokenId: string
): Promise<OpenKitAccessTokenRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.tokenGetRead,
    { tokenId }
  );
}

export async function resolveSessionDeploymentAdminTokenIdOffMain(
  dataRoot: string,
  ownerUserId: string,
  now?: Date
): Promise<string | null> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.tokenSessionAdminResolveRead,
    { ownerUserId, ...(now ? { now: now.toISOString() } : {}) }
  );
}

export async function listOwnedServerAdminTokensOffMain(
  dataRoot: string,
  ownerUserId: string,
  now?: Date
): Promise<{ defaultTokenId: string | null; items: OpenKitAccessTokenRecord[] }> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.tokenOwnedAdminListRead,
    { ownerUserId, ...(now ? { now: now.toISOString() } : {}) }
  );
}

export async function readCredentialSnapshotOffMain(
  dataRoot: string,
  input: {
    readonly actor: Actor;
    readonly serverMode: boolean;
    readonly delivery?: string | undefined;
    readonly now?: Date | undefined;
    readonly serverPolicy?: PolicyDocumentV1 | undefined;
    readonly serverPolicyUnavailable?: boolean | undefined;
  }
): Promise<CredentialSnapshot> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.credentialSnapshotRead,
    {
      actor: presentControlFacts(input.actor),
      serverMode: input.serverMode,
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      ...(input.now ? { now: input.now.toISOString() } : {}),
      ...(input.serverPolicy ? { serverPolicy: input.serverPolicy } : {}),
      ...(input.serverPolicyUnavailable ? { serverPolicyUnavailable: true } : {}),
    }
  );
}

export async function sessionExistsOffMain(
  dataRoot: string,
  sessionId: string,
  userId: string
): Promise<boolean> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.sessionExistsRead,
    { sessionId, userId }
  );
}

export async function applyAccessTokenLifecycleOffMain(
  dataRoot: string,
  input: ControlAccessTokenLifecycle,
  options?: { readonly serverPolicy?: PolicyDocumentV1 | undefined }
) {
  let verifiedOwnerWorkspaceIds: string[] | undefined;
  if (input.kind === 'issue' && input.workspaceIds.length > 0) {
    verifiedOwnerWorkspaceIds = [];
    for (const workspaceId of input.workspaceIds) {
      const core = await readCoreAuthorityOffMain(dataRoot, {
        dataRoot,
        mode: 'workspace',
        targetWorkspaceId: workspaceId,
      });
      const visible = core.visibleWorkspaces.find((entry) => entry.workspaceId === workspaceId);
      if (!visible) continue;
      try {
        const snapshot = await readWorkspaceMembershipOffMain(dataRoot, {
          dataRoot,
          workspaceId,
          generation: visible.generation,
          selection: { memberUserIds: [input.ownerUserId, visible.ownerUserId] },
        });
        const isActiveMember = snapshot.members.some(
          (row) => row.user_id === input.ownerUserId && row.status === 'active'
        );
        if (isActiveMember) {
          verifiedOwnerWorkspaceIds.push(workspaceId);
        }
      } catch {
        // Unavailable or non-active Workspace generation fails closed as unverified.
      }
    }
  }
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.tokenLifecycle,
    {
      input,
      ...(verifiedOwnerWorkspaceIds ? { verifiedOwnerWorkspaceIds } : {}),
      ...(options?.serverPolicy ? { serverPolicy: options.serverPolicy } : {}),
    }
  );
  return value;
}

export async function setDefaultServerAdminTokenOffMain(
  dataRoot: string,
  input: {
    readonly ownerUserId: string;
    readonly tokenId: string;
    readonly now?: Date | undefined;
  }
) {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.tokenDefaultAdminSet,
    {
      ownerUserId: input.ownerUserId,
      tokenId: input.tokenId,
      ...(input.now ? { now: input.now.toISOString() } : {}),
    }
  );
  return value;
}

export async function readBetterAuthOffMain(dataRoot: string, query: BetterAuthReadQuery) {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.betterAuthRead,
    query
  );
}

export async function writeBetterAuthOffMain(
  dataRoot: string,
  input: ControlBetterAuthInput
): Promise<BetterAuthTxOutcome> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.betterAuthWrite,
    input
  );
  return value;
}

export async function disableCanonicalUserOffMain(
  dataRoot: string,
  input: {
    readonly actor: Actor;
    readonly targetUserId: string;
    readonly requestId: string;
    readonly serverMode?: boolean | undefined;
    readonly serverPolicy?: PolicyDocumentV1 | undefined;
  }
): Promise<{ readonly replayed: boolean; readonly value: DisabledCanonicalUser }> {
  try {
    const result = await getCoreStorageClient(dataRoot).write(
      coreStorageTarget(dataRoot),
      identityStorageOps.userDisable,
      {
        actor: presentControlFacts(input.actor),
        targetUserId: input.targetUserId,
        requestId: input.requestId,
        ...(input.serverMode !== undefined ? { serverMode: input.serverMode } : {}),
        ...(input.serverPolicy ? { serverPolicy: input.serverPolicy } : {}),
      }
    );
    await notifyVaultEnding(dataRoot, {
      kind: 'owner-disabled',
      userId: input.targetUserId,
      outcome: 'stored',
    });
    return result;
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
      await notifyVaultEnding(dataRoot, {
        kind: 'owner-disabled',
        userId: input.targetUserId,
        outcome: 'unknown',
      });
    }
    throw error;
  }
}

export async function applyAdminRecoveryOffMain(
  dataRoot: string,
  input: ControlAdminRecoveryInput
): Promise<string> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreStorageTarget(dataRoot),
    identityStorageOps.adminRecovery,
    input
  );
  return value.auditEventId;
}

/** Reads bootstrap ceremony ownership and exact-token match off Main (used by nanohost.enroll admission). */
export async function readBootstrapAuthorityOffMain(
  dataRoot: string,
  actor: Actor
): Promise<{ owner: boolean; bootstrap: boolean }> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.bootstrapAuthorityRead,
    { actor: presentControlFacts(actor) }
  );
}

export async function listUsableDeploymentAdminsOffMain(
  dataRoot: string,
  options: { readonly serverMode: boolean; readonly now?: Date | undefined }
): Promise<readonly { readonly userId: string; readonly personalWorkspaceId: string }[]> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.usableDeploymentAdminsRead,
    {
      serverMode: options.serverMode,
      ...(options.now ? { now: options.now.toISOString() } : {}),
    }
  );
}

export async function readCoreAuthorityOffMain(
  dataRoot: string,
  input: {
    readonly dataRoot: string;
    readonly mode: 'none' | 'workspace' | 'all';
    readonly targetWorkspaceId?: string | undefined;
    readonly selfProtection?: true | undefined;
    readonly actor?: WorkspaceAuthorityActorInput | undefined;
    readonly extraUserIds?: readonly string[] | undefined;
    readonly extraTokenIds?: readonly string[] | undefined;
    readonly includeAdminTokensForUserIds?: readonly string[] | undefined;
  }
): Promise<CoreAuthorityReadResult> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.coreAuthorityRead,
    input
  );
}

export async function readWorkspaceMembershipOffMain(
  dataRoot: string,
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly generation: number;
    readonly selection: WorkspaceMembershipSelection;
    readonly compareDecision?: true | undefined;
  }
): Promise<WorkspaceMembershipSnapshot> {
  return getCoreStorageClient(dataRoot).read(
    workspaceIdentityTarget(dataRoot, input.workspaceId, input.generation),
    identityStorageOps.workspaceMembershipRead,
    input
  );
}

/** Reads redacted auth, sign-up, bootstrap, token, and session posture facts off-Main. */
export async function readAuthSecurityPostureOffMain(
  dataRoot: string,
  options: {
    readonly serverMode: boolean;
    readonly now?: Date | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<AuthSecurityPostureSummary> {
  return getCoreStorageClient(dataRoot).read(
    coreStorageTarget(dataRoot),
    identityStorageOps.authSecurityPostureRead,
    {
      serverMode: options.serverMode,
      ...(options.now ? { now: options.now.toISOString() } : {}),
    },
    { signal: options.signal }
  );
}
