import { deriveEntityId } from '@openkit/protocol';
import { recordServerAuditEvent, recordServerAuditEventOnce } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  authorizeServerCaller,
  CORE_CALLER,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, nanohostTarget } from '../storage/workspace-target.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import {
  type ControlNanoHostTransportInput,
  ControlNanoHostTransportInputSchema,
  type ControlNanoHostTransportResult,
  ControlNanoHostTransportResultSchema,
  type NanoHostTransportTokenRow,
  nanoHostTransportAdminFacts,
  readNanoHostTransportTokenRecord,
} from './nanohost-transport-codecs.js';
import {
  evaluateNanoHostTransportTokenUsability,
  NANOHOST_TRANSPORT_TOKEN_SCOPE,
  NANOHOST_TRANSPORT_TOKEN_TYPE,
} from './nanohost-transport-token.js';
import type {
  NanoHostTransportTokenRecord,
  VerifiedNanoHostTransportTokenRecord,
} from './nanohost-transport-token-store.js';

/** Verified deployment administrator decision obtained off-Main from Core before NanoHost mutation. */
export interface HostsAdminAuthority {
  readonly isDeploymentAdministrator: boolean;
  readonly actorUserId: string;
  readonly tokenId?: string | null | undefined;
}

/** Redacted NanoHost identity enrollment state read off-Main. */
export interface NanoHostTransportIdentitySnapshot {
  readonly identityId: string;
  readonly deploymentId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly decommissionedAt: string | null;
}

/** Redacted NanoHost token and issuance generation count read off-Main before sink delivery. */
export interface NanoHostTransportDeliverySnapshot {
  readonly token: NanoHostTransportTokenRecord;
  readonly issuanceGeneration: number;
}

interface HostsAvailableInput {
  readonly scope: 'nanohost';
}

interface GetTransportTokenInput {
  readonly tokenId: string;
}

interface FindTransportTokenInput {
  readonly tokenHash: string;
}

interface ListTransportTokensInput {
  readonly scope: 'nanohost';
}

interface GetTransportIdentityInput {
  readonly identityId: string;
  readonly deploymentId: string;
}

interface GetTransportDeliveryInput {
  readonly tokenId: string;
}

interface VerifyDeploymentAdminInput {
  readonly actor: {
    readonly kind: 'local' | 'session' | 'token';
    readonly userId: string;
    readonly tokenId?: string | undefined;
    readonly adminTokenId?: string | undefined;
    readonly tokenScope?: string | undefined;
  };
  readonly nowIso?: string | undefined;
}

interface VerifyDeploymentAdminResult {
  readonly authorized: boolean;
  readonly userId: string;
  readonly tokenId: string | null;
}

type NanoHostLocalMutationInput = Exclude<
  ControlNanoHostTransportInput,
  { readonly kind: 'lifecycle-audit' | 'decommission-audit' }
>;

type NanoHostAuditMutationInput = Extract<
  ControlNanoHostTransportInput,
  { readonly kind: 'lifecycle-audit' | 'decommission-audit' }
>;

interface MutateNanoHostTransportPayload {
  readonly command: NanoHostLocalMutationInput;
  readonly caller: StorageCaller;
}

function assertObjectRecord(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Hosts',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Hosts',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function selectTokenRowInTx(
  tx: StorageReadTx,
  tokenId: string
): Omit<NanoHostTransportTokenRow, 'token_hash'> | undefined {
  return tx.get<Omit<NanoHostTransportTokenRow, 'token_hash'>>(
    `SELECT token_id, owner_nanohost_identity_id, token_type, scope, deployment_id,
            status, issued_at, expires_at, revoked_at, predecessor_token_id,
            rotation_overlap_expires_at, responsible_server_admin_actor_id,
            last_used_at, last_used_channel, last_used_source
     FROM nanohost_transport_tokens
     WHERE token_id = ?`,
    tokenId
  );
}

function getTokenRecordInTx(
  tx: StorageReadTx,
  tokenId: string
): NanoHostTransportTokenRecord | null {
  const row = selectTokenRowInTx(tx, tokenId);
  return row ? readNanoHostTransportTokenRecord(row) : null;
}

function isIdentityActiveInTx(
  tx: StorageReadTx,
  identityId: string,
  deploymentId: string
): boolean {
  return (
    tx.get(
      `SELECT 1 FROM nanohost_integration_identities
       WHERE identity_id = ? AND deployment_id = ? AND status = 'active'`,
      identityId,
      deploymentId
    ) !== undefined
  );
}

function countIssuanceGenerationInTx(
  tx: StorageReadTx,
  ownerNanoHostIdentityId: string,
  deploymentId: string
): number {
  const row = tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count FROM nanohost_transport_tokens
     WHERE owner_nanohost_identity_id = ? AND deployment_id = ?`,
    ownerNanoHostIdentityId,
    deploymentId
  );
  return row?.count ?? 0;
}

function createTokenInTx(
  tx: StorageWriteTx,
  input: Extract<ControlNanoHostTransportInput, { readonly kind: 'issue' }>['record'],
  nowIso: string
): NanoHostTransportTokenRecord {
  if (!isIdentityActiveInTx(tx, input.ownerNanoHostIdentityId, input.deploymentId)) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'active-identity',
      stage: 'execute',
    });
  }
  const issuedAt = input.now ? input.now.toISOString() : nowIso;
  tx.run(
    `INSERT INTO nanohost_transport_tokens (
      token_id,
      token_hash,
      owner_nanohost_identity_id,
      token_type,
      scope,
      deployment_id,
      status,
      issued_at,
      expires_at,
      predecessor_token_id,
      responsible_server_admin_actor_id
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    input.tokenId,
    input.tokenHash,
    input.ownerNanoHostIdentityId,
    NANOHOST_TRANSPORT_TOKEN_TYPE,
    NANOHOST_TRANSPORT_TOKEN_SCOPE,
    input.deploymentId,
    issuedAt,
    input.expiresAt,
    input.predecessorTokenId ?? null,
    input.responsibleServerAdminActorId
  );
  const record = getTokenRecordInTx(tx, input.tokenId);
  if (!record) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'token-created',
      stage: 'execute',
    });
  }
  return record;
}

function enrollIdentityInTx(
  tx: StorageWriteTx,
  input: Extract<ControlNanoHostTransportInput, { readonly kind: 'enroll' }>['record'],
  nowIso: string
): NanoHostTransportTokenRecord {
  const { ownerNanoHostIdentityId, deploymentId } = input;
  const isFenced = tx.get(
    `SELECT 1 FROM nanohost_runtime_targets WHERE identity_id = ? AND lifecycle_state = 'Fenced'`,
    ownerNanoHostIdentityId
  );
  if (isFenced)
    throw new StorageOperationRefusalError('nanohost_fenced', {
      owner: 'Hosts',
      check: 'enroll-fenced',
      stage: 'execute',
    });
  const exact = tx.get<{ readonly status: string }>(
    `SELECT status FROM nanohost_integration_identities
     WHERE identity_id = ? AND deployment_id = ?`,
    ownerNanoHostIdentityId,
    deploymentId
  );
  if (!exact) {
    const history = tx.get(
      `SELECT 1 FROM nanohost_transport_tokens
       WHERE owner_nanohost_identity_id = ? AND deployment_id = ?
       LIMIT 1`,
      ownerNanoHostIdentityId,
      deploymentId
    );
    if (history) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Hosts',
        check: 'enroll-history-conflict',
        stage: 'execute',
      });
    }
    const createdAt = input.now ? input.now.toISOString() : nowIso;
    tx.run(
      `INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at)
       VALUES (?, ?, 'active', ?)`,
      ownerNanoHostIdentityId,
      deploymentId,
      createdAt
    );
    return createTokenInTx(tx, input, nowIso);
  }

  if (exact.status === 'active' || exact.status !== 'decommissioned') {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'enroll-status',
      stage: 'execute',
    });
  }

  const reactivated = tx.run(
    `UPDATE nanohost_integration_identities
     SET status = 'active', decommissioned_at = NULL
     WHERE identity_id = ? AND deployment_id = ? AND status = 'decommissioned'`,
    ownerNanoHostIdentityId,
    deploymentId
  );
  if (reactivated.changes !== 1) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'enroll-reactivate',
      stage: 'execute',
    });
  }
  return createTokenInTx(tx, input, nowIso);
}

function verifyTokenInTx(
  tx: StorageWriteTx,
  expectedHash: string,
  options: {
    readonly channel?: string | undefined;
    readonly now?: Date | undefined;
    readonly source?: string | undefined;
  },
  nowIso: string
): VerifiedNanoHostTransportTokenRecord | null {
  const row = tx.get<NanoHostTransportTokenRow>(
    `SELECT token_id, token_hash, owner_nanohost_identity_id, token_type, scope, deployment_id,
            status, issued_at, expires_at, revoked_at, predecessor_token_id,
            rotation_overlap_expires_at, responsible_server_admin_actor_id,
            last_used_at, last_used_channel, last_used_source
     FROM nanohost_transport_tokens
     WHERE token_hash = ?`,
    expectedHash
  );
  if (!row || row.token_hash !== expectedHash) return null;
  if (
    row.token_type !== NANOHOST_TRANSPORT_TOKEN_TYPE ||
    row.scope !== NANOHOST_TRANSPORT_TOKEN_SCOPE ||
    !isIdentityActiveInTx(tx, row.owner_nanohost_identity_id, row.deployment_id)
  ) {
    return null;
  }
  const nowDate = options.now ?? new Date(nowIso);
  const usability = evaluateNanoHostTransportTokenUsability(
    {
      expiresAt: row.expires_at,
      rotationOverlapExpiresAt: row.rotation_overlap_expires_at,
      status: row.status,
    },
    nowDate
  );
  if (!usability.usable) return null;

  const lastUsedAt = nowDate.toISOString();
  tx.run(
    `UPDATE nanohost_transport_tokens
     SET last_used_at = ?, last_used_channel = ?, last_used_source = ?
     WHERE token_id = ?`,
    lastUsedAt,
    options.channel ?? null,
    options.source ?? null,
    row.token_id
  );
  return getTokenRecordInTx(tx, row.token_id);
}

function revokeTokenInTx(
  tx: StorageWriteTx,
  tokenId: string,
  nowIso: string
): NanoHostTransportTokenRecord | null {
  tx.run(
    `UPDATE nanohost_transport_tokens
     SET status = 'revoked', revoked_at = ?
     WHERE token_id = ? AND status != 'revoked'`,
    nowIso,
    tokenId
  );
  return getTokenRecordInTx(tx, tokenId);
}

function rotateTokenInTx(
  tx: StorageWriteTx,
  input: Extract<ControlNanoHostTransportInput, { readonly kind: 'rotate' }>,
  nowIso: string
): {
  readonly record: NanoHostTransportTokenRecord;
  readonly rotatedRecord: NanoHostTransportTokenRecord;
} | null {
  const current = getTokenRecordInTx(tx, input.tokenId);
  const nowDate = input.now ?? new Date(nowIso);
  if (
    !current ||
    current.status !== 'active' ||
    !evaluateNanoHostTransportTokenUsability(
      {
        expiresAt: current.expiresAt,
        rotationOverlapExpiresAt: current.rotationOverlapExpiresAt,
        status: current.status,
      },
      nowDate
    ).usable
  ) {
    return null;
  }
  const overlapExpiresAt = new Date(nowDate.getTime() + input.overlapSeconds * 1000).toISOString();
  tx.run(
    `UPDATE nanohost_transport_tokens
     SET status = 'rotated', rotation_overlap_expires_at = ?
     WHERE token_id = ?`,
    overlapExpiresAt,
    input.tokenId
  );
  const record = createTokenInTx(
    tx,
    {
      tokenId: input.successorTokenId,
      tokenHash: input.successorTokenHash,
      deploymentId: current.deploymentId,
      expiresAt: current.expiresAt,
      now: nowDate,
      ownerNanoHostIdentityId: current.ownerNanoHostIdentityId,
      predecessorTokenId: current.tokenId,
      responsibleServerAdminActorId: current.responsibleServerAdminActorId,
    },
    nowIso
  );
  const rotatedRecord = getTokenRecordInTx(tx, input.tokenId);
  if (!rotatedRecord) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'rotate-readback',
      stage: 'execute',
    });
  }
  return { record, rotatedRecord };
}

function completeCutoverInTx(
  tx: StorageWriteTx,
  tokenId: string,
  nowIso: string
): NanoHostTransportTokenRecord | null {
  const current = getTokenRecordInTx(tx, tokenId);
  if (!current) return null;
  tx.run(
    `UPDATE nanohost_transport_tokens
     SET status = 'rotated', rotation_overlap_expires_at = ?
     WHERE token_id = ? AND status != 'revoked'`,
    nowIso,
    tokenId
  );
  return getTokenRecordInTx(tx, tokenId);
}

function abortRotationInTx(
  tx: StorageWriteTx,
  input: Extract<ControlNanoHostTransportInput, { readonly kind: 'abort' }>,
  nowIso: string
): {
  readonly predecessor: NanoHostTransportTokenRecord;
  readonly successor: NanoHostTransportTokenRecord;
} | null {
  const predecessor = getTokenRecordInTx(tx, input.predecessorTokenId);
  const successor = getTokenRecordInTx(tx, input.successorTokenId);
  if (!predecessor || !successor) return null;

  const atIso = input.now ? input.now.toISOString() : nowIso;
  revokeTokenInTx(tx, input.successorTokenId, atIso);
  tx.run(
    `UPDATE nanohost_transport_tokens
     SET status = 'active', rotation_overlap_expires_at = NULL, revoked_at = NULL
     WHERE token_id = ? AND status = 'rotated' AND revoked_at IS NULL`,
    input.predecessorTokenId
  );
  const restored = getTokenRecordInTx(tx, input.predecessorTokenId);
  const revokedSuccessor = getTokenRecordInTx(tx, input.successorTokenId);
  if (!restored || !revokedSuccessor) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'abort-readback',
      stage: 'execute',
    });
  }
  return { predecessor: restored, successor: revokedSuccessor };
}

/** Ends every Token of one Host and its identity, so that nothing on that machine can call Core again. */
export function endHostCredentialsInTx(
  tx: StorageWriteTx,
  host: { readonly identityId: string; readonly deploymentId: string },
  atIso: string
): { readonly revoked: NanoHostTransportTokenRecord[]; readonly wasActive: boolean } {
  const rows = tx.all<{ readonly token_id: string }>(
    `SELECT token_id FROM nanohost_transport_tokens
     WHERE owner_nanohost_identity_id = ? AND status != 'revoked'`,
    host.identityId
  );
  const revoked: NanoHostTransportTokenRecord[] = [];
  for (const row of rows) {
    const rec = revokeTokenInTx(tx, row.token_id, atIso);
    if (rec) revoked.push(rec);
  }
  const updated = tx.run(
    `UPDATE nanohost_integration_identities
     SET status = 'decommissioned', decommissioned_at = ?
     WHERE identity_id = ? AND deployment_id = ? AND status = 'active'`,
    atIso,
    host.identityId,
    host.deploymentId
  );
  return { revoked, wasActive: updated.changes === 1 };
}

function decommissionInTx(
  tx: StorageWriteTx,
  input: Extract<ControlNanoHostTransportInput, { readonly kind: 'decommission' }>,
  nowIso: string
): {
  readonly identityId: string;
  readonly decommissionedAt: string;
  readonly records: NanoHostTransportTokenRecord[];
} {
  const isFenced = tx.get(
    `SELECT 1 FROM nanohost_runtime_targets WHERE identity_id = ? AND lifecycle_state = 'Fenced'`,
    input.identityId
  );
  if (isFenced) {
    throw new StorageOperationRefusalError('nanohost_fenced', {
      owner: 'Hosts',
      check: 'decommission-fenced',
      stage: 'execute',
    });
  }
  const identity = tx.get<{ readonly status: string; readonly decommissioned_at: string | null }>(
    `SELECT status, decommissioned_at
     FROM nanohost_integration_identities
     WHERE identity_id = ? AND deployment_id = ?`,
    input.identityId,
    input.deploymentId
  );
  if (!identity) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Hosts',
      check: 'decommission-identity',
      stage: 'execute',
    });
  }
  if (identity.status === 'active') {
    const atIso = input.now ? input.now.toISOString() : nowIso;
    const { revoked, wasActive } = endHostCredentialsInTx(tx, input, atIso);
    if (!wasActive) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Hosts',
        check: 'decommission-identity',
        stage: 'execute',
      });
    }
    return { identityId: input.identityId, decommissionedAt: atIso, records: revoked };
  }
  if (identity.status === 'decommissioned' && identity.decommissioned_at !== null) {
    const decommissionedAt = identity.decommissioned_at;
    const rows = tx.all<Omit<NanoHostTransportTokenRow, 'token_hash'>>(
      `SELECT token_id, owner_nanohost_identity_id, token_type, scope, deployment_id,
              status, issued_at, expires_at, revoked_at, predecessor_token_id,
              rotation_overlap_expires_at, responsible_server_admin_actor_id,
              last_used_at, last_used_channel, last_used_source
       FROM nanohost_transport_tokens
       WHERE owner_nanohost_identity_id = ? AND deployment_id = ?
         AND status = 'revoked' AND revoked_at = ?
       ORDER BY token_id`,
      input.identityId,
      input.deploymentId,
      decommissionedAt
    );
    return {
      identityId: input.identityId,
      decommissionedAt,
      records: rows.map(readNanoHostTransportTokenRecord),
    };
  }
  throw new StorageOperationRefusalError('conflict', {
    owner: 'Hosts',
    check: 'decommission-identity',
    stage: 'execute',
  });
}

function isCoreAccessTokenUsable(
  row: {
    readonly status: string;
    readonly expires_at: string;
    readonly rotated_grace_expires_at: string | null;
  },
  nowMs: number
): boolean {
  if (row.status === 'revoked' || row.status === 'expired') return false;
  const expiresMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return false;
  if (row.status === 'rotated') {
    const graceMs = row.rotated_grace_expires_at ? Date.parse(row.rotated_grace_expires_at) : 0;
    return Number.isFinite(graceMs) && graceMs > nowMs;
  }
  return row.status === 'active';
}

function verifyDeploymentAdminInCoreTx(
  tx: StorageReadTx,
  input: VerifyDeploymentAdminInput
): VerifyDeploymentAdminResult {
  const { actor } = input;
  const user = tx.get<{ readonly status: string }>(
    `SELECT status FROM users WHERE id = ?`,
    actor.userId
  );
  if (!user || user.status !== 'active') {
    return { authorized: false, userId: actor.userId, tokenId: null };
  }
  if (actor.kind === 'local') {
    return { authorized: true, userId: actor.userId, tokenId: null };
  }
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    return { authorized: false, userId: actor.userId, tokenId: null };
  }
  if (actor.kind === 'session') {
    if (!actor.adminTokenId) {
      return { authorized: false, userId: actor.userId, tokenId: null };
    }
    const tokens = tx.all<{
      readonly token_id: string;
      readonly status: string;
      readonly expires_at: string;
      readonly rotated_grace_expires_at: string | null;
    }>(
      `SELECT token_id, status, expires_at, rotated_grace_expires_at
       FROM openkit_access_tokens
       WHERE owner_user_id = ? AND scope = 'server-admin' AND status IN ('active', 'rotated')
       ORDER BY issued_at DESC, token_id DESC`,
      actor.userId
    );
    const usable = tokens.filter((row) => isCoreAccessTokenUsable(row, nowMs));
    if (usable.length === 0) {
      return { authorized: false, userId: actor.userId, tokenId: null };
    }
    return { authorized: true, userId: actor.userId, tokenId: usable[0]!.token_id };
  }
  if (!actor.tokenId || actor.tokenScope !== 'server-admin') {
    return { authorized: false, userId: actor.userId, tokenId: null };
  }
  const row = tx.get<{
    readonly token_id: string;
    readonly owner_user_id: string;
    readonly scope: string;
    readonly status: string;
    readonly expires_at: string;
    readonly rotated_grace_expires_at: string | null;
  }>(
    `SELECT token_id, owner_user_id, scope, status, expires_at, rotated_grace_expires_at
     FROM openkit_access_tokens
     WHERE token_id = ?`,
    actor.tokenId
  );
  if (
    !row ||
    row.owner_user_id !== actor.userId ||
    row.scope !== 'server-admin' ||
    !isCoreAccessTokenUsable(row, nowMs)
  ) {
    return { authorized: false, userId: actor.userId, tokenId: null };
  }
  return { authorized: true, userId: actor.userId, tokenId: row.token_id };
}

/** The Token that a transport write names, or the identity that a decommission ends. */
function requestedTransportKey(
  tx: StorageReadTx,
  command: MutateNanoHostTransportPayload['command']
): string | null {
  switch (command.kind) {
    case 'issue':
    case 'enroll':
      return command.record.tokenId;
    case 'verify':
      return (
        tx.get<{ readonly token_id: string }>(
          'SELECT token_id FROM nanohost_transport_tokens WHERE token_hash = ?',
          command.tokenHash
        )?.token_id ?? null
      );
    case 'abort':
      return command.predecessorTokenId;
    case 'decommission':
      return command.identityId;
    default:
      return command.tokenId;
  }
}

function transportResultKey(result: ControlNanoHostTransportResult): string | null {
  switch (result.kind) {
    case 'record':
      return result.record?.tokenId ?? null;
    case 'rotation':
      return result.result?.rotatedRecord.tokenId ?? null;
    case 'abort':
      return result.result?.predecessor.tokenId ?? null;
    case 'decommission':
      return result.identityId;
    default:
      return null;
  }
}

/** Sealed Hosts transport token and admin-check operations registered in `storage-operations/hosts.ts`. */
export const hostsTransportStorageOperations = defineOwnerStorageOperations('Hosts', {
  available: {
    kind: 'read',
    op: 'hosts.available',
    families: ['nanohost'],
    validateInput: (payload: unknown): HostsAvailableInput => {
      assertObjectRecord(payload, 'hosts.available');
      return { scope: 'nanohost' };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): boolean => value === true,
    handler: (ctx): boolean => {
      const present = new Set(
        ctx.tx
          .all<{ readonly name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .map((row) => row.name)
      );
      for (const table of nanoHostStoreDescriptor.requiredTables) {
        if (!present.has(table)) {
          throw new StorageOperationRefusalError('recovery_required', {
            owner: 'Hosts',
            check: 'required-tables',
            stage: 'execute',
          });
        }
      }
      return true;
    },
  },

  getToken: {
    kind: 'read',
    op: 'hosts.transport-token.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetTransportTokenInput => {
      const obj = assertObjectRecord(payload, 'hosts.transport-token.get');
      return { tokenId: assertNonEmptyString(obj.tokenId, 'tokenId') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostTransportTokenRecord | null => {
      if (value === null) return null;
      const obj = assertObjectRecord(value, 'token-record');
      if ('tokenHash' in obj || 'token_hash' in obj || 'secret' in obj) {
        throw new StorageOperationRefusalError('forbidden', {
          owner: 'Hosts',
          check: 'redacted-token',
          stage: 'project',
        });
      }
      return value as NanoHostTransportTokenRecord;
    },
    handler: (ctx, input: GetTransportTokenInput): NanoHostTransportTokenRecord | null =>
      getTokenRecordInTx(ctx.tx, input.tokenId),
  },

  /** Names the Token that a call used, also when it expired or was replaced, but not a withdrawn one. */
  findToken: {
    kind: 'read',
    op: 'hosts.transport-token.find',
    families: ['nanohost'],
    validateInput: (payload: unknown): FindTransportTokenInput => {
      const obj = assertObjectRecord(payload, 'hosts.transport-token.find');
      return { tokenHash: assertNonEmptyString(obj.tokenHash, 'tokenHash') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): string | null =>
      value === null ? null : assertNonEmptyString(value, 'token-id'),
    handler: (ctx, { tokenHash }: FindTransportTokenInput): string | null =>
      ctx.tx.get<{ readonly tokenId: string }>(
        `SELECT token_id AS tokenId FROM nanohost_transport_tokens
         WHERE token_hash = ? AND status <> 'revoked'`,
        tokenHash
      )?.tokenId ?? null,
  },

  listTokens: {
    kind: 'read',
    op: 'hosts.transport-token.list',
    families: ['nanohost'],
    validateInput: (payload: unknown): ListTransportTokensInput => {
      assertObjectRecord(payload, 'hosts.transport-token.list');
      return { scope: 'nanohost' };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostTransportTokenRecord[] => {
      if (!Array.isArray(value)) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'token-list',
          stage: 'project',
        });
      }
      for (const item of value) {
        const obj = assertObjectRecord(item, 'token-record');
        if ('tokenHash' in obj || 'token_hash' in obj || 'secret' in obj) {
          throw new StorageOperationRefusalError('forbidden', {
            owner: 'Hosts',
            check: 'redacted-token',
            stage: 'project',
          });
        }
      }
      return value as NanoHostTransportTokenRecord[];
    },
    handler: (ctx): NanoHostTransportTokenRecord[] => {
      const rows = ctx.tx.all<Omit<NanoHostTransportTokenRow, 'token_hash'>>(
        `SELECT token_id, owner_nanohost_identity_id, token_type, scope, deployment_id,
                status, issued_at, expires_at, revoked_at, predecessor_token_id,
                rotation_overlap_expires_at, responsible_server_admin_actor_id,
                last_used_at, last_used_channel, last_used_source
         FROM nanohost_transport_tokens
         ORDER BY issued_at DESC, token_id DESC`
      );
      return rows.map(readNanoHostTransportTokenRecord);
    },
  },

  getIdentity: {
    kind: 'read',
    op: 'hosts.transport-identity.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetTransportIdentityInput => {
      const obj = assertObjectRecord(payload, 'hosts.transport-identity.get');
      return {
        identityId: assertNonEmptyString(obj.identityId, 'identityId'),
        deploymentId: assertNonEmptyString(obj.deploymentId, 'deploymentId'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostTransportIdentitySnapshot | null =>
      value === null ? null : (value as NanoHostTransportIdentitySnapshot),
    handler: (ctx, input: GetTransportIdentityInput): NanoHostTransportIdentitySnapshot | null => {
      const row = ctx.tx.get<{
        readonly identity_id: string;
        readonly deployment_id: string;
        readonly status: string;
        readonly created_at: string;
        readonly decommissioned_at: string | null;
      }>(
        `SELECT identity_id, deployment_id, status, created_at, decommissioned_at
         FROM nanohost_integration_identities
         WHERE identity_id = ? AND deployment_id = ?`,
        input.identityId,
        input.deploymentId
      );
      if (!row) return null;
      return {
        identityId: row.identity_id,
        deploymentId: row.deployment_id,
        status: row.status,
        createdAt: row.created_at,
        decommissionedAt: row.decommissioned_at,
      };
    },
  },

  getDelivery: {
    kind: 'read',
    op: 'hosts.transport-delivery.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetTransportDeliveryInput => {
      const obj = assertObjectRecord(payload, 'hosts.transport-delivery.get');
      return { tokenId: assertNonEmptyString(obj.tokenId, 'tokenId') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostTransportDeliverySnapshot | null =>
      value === null ? null : (value as NanoHostTransportDeliverySnapshot),
    handler: (ctx, input: GetTransportDeliveryInput): NanoHostTransportDeliverySnapshot | null => {
      const token = getTokenRecordInTx(ctx.tx, input.tokenId);
      if (!token) return null;
      const issuanceGeneration = countIssuanceGenerationInTx(
        ctx.tx,
        token.ownerNanoHostIdentityId,
        token.deploymentId
      );
      return { token, issuanceGeneration };
    },
  },

  verifyAdmin: {
    kind: 'read',
    op: 'hosts.admin.verify',
    families: ['core'],
    validateInput: (payload: unknown): VerifyDeploymentAdminInput => {
      const obj = assertObjectRecord(payload, 'hosts.admin.verify');
      const actorObj = assertObjectRecord(obj.actor, 'actor');
      const kind = actorObj.kind;
      if (kind !== 'local' && kind !== 'session' && kind !== 'token') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'actor-kind',
          stage: 'validate',
        });
      }
      return {
        actor: {
          kind,
          userId: assertNonEmptyString(actorObj.userId, 'actor.userId'),
          ...(typeof actorObj.tokenId === 'string' ? { tokenId: actorObj.tokenId } : {}),
          ...(typeof actorObj.adminTokenId === 'string'
            ? { adminTokenId: actorObj.adminTokenId }
            : {}),
          ...(typeof actorObj.tokenScope === 'string' ? { tokenScope: actorObj.tokenScope } : {}),
        },
        ...(typeof obj.nowIso === 'string' ? { nowIso: obj.nowIso } : {}),
      };
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): VerifyDeploymentAdminResult => {
      const obj = assertObjectRecord(value, 'admin-verify-result');
      if (typeof obj.authorized !== 'boolean' || typeof obj.userId !== 'string') {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'admin-verify-output',
          stage: 'project',
        });
      }
      return value as VerifyDeploymentAdminResult;
    },
    handler: (ctx, input: VerifyDeploymentAdminInput): VerifyDeploymentAdminResult =>
      verifyDeploymentAdminInCoreTx(ctx.tx, input),
  },

  mutate: {
    kind: 'write',
    op: 'hosts.transport.mutate',
    families: ['nanohost'],
    validateInput: (payload: unknown): MutateNanoHostTransportPayload => {
      const obj = assertObjectRecord(payload, 'hosts.transport.mutate');
      const parsed = ControlNanoHostTransportInputSchema.safeParse(obj.command);
      if (
        !parsed.success ||
        parsed.data.kind === 'lifecycle-audit' ||
        parsed.data.kind === 'decommission-audit'
      ) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'transport-command',
          stage: 'validate',
        });
      }
      return {
        command: parsed.data,
        caller: parseStorageCaller(obj.caller),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (
      _ctx,
      input: MutateNanoHostTransportPayload
    ): StorageAuthorityDecision<StorageCaller> => {
      if (input.command.kind === 'verify') {
        return { allowed: true, grant: input.caller };
      }
      if ('actor' in input.command && input.command.actor) {
        if (
          input.caller.kind !== 'user' ||
          !input.caller.isDeploymentAdministrator ||
          input.caller.userId !== input.command.actor.userId
        ) {
          return { allowed: false, refusal: 'deployment_admin_required' };
        }
        return { allowed: true, grant: input.caller };
      }
      return authorizeServerCaller(input.caller);
    },
    validateOutput: (value: unknown): ControlNanoHostTransportResult => {
      const parsed = ControlNanoHostTransportResultSchema.safeParse(value);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'transport-output',
          stage: 'project',
        });
      }
      return parsed.data;
    },
    answer: {
      requested: (ctx: StorageReadContext, input: MutateNanoHostTransportPayload) =>
        requestedTransportKey(ctx.tx, input.command),
      key: transportResultKey,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: MutateNanoHostTransportPayload): ControlNanoHostTransportResult => {
      const cmd = input.command;
      switch (cmd.kind) {
        case 'issue':
          return { kind: 'record', record: createTokenInTx(ctx.tx, cmd.record, ctx.now) };
        case 'enroll':
          return { kind: 'record', record: enrollIdentityInTx(ctx.tx, cmd.record, ctx.now) };
        case 'verify':
          return {
            kind: 'record',
            record: verifyTokenInTx(ctx.tx, cmd.tokenHash, cmd, ctx.now),
          };
        case 'revoke':
          return {
            kind: 'record',
            record: revokeTokenInTx(ctx.tx, cmd.tokenId, cmd.now ? cmd.now.toISOString() : ctx.now),
          };
        case 'cutover':
          return {
            kind: 'record',
            record: completeCutoverInTx(
              ctx.tx,
              cmd.tokenId,
              cmd.now ? cmd.now.toISOString() : ctx.now
            ),
          };
        case 'rotate':
          return { kind: 'rotation', result: rotateTokenInTx(ctx.tx, cmd, ctx.now) };
        case 'abort':
          return { kind: 'abort', result: abortRotationInTx(ctx.tx, cmd, ctx.now) };
        case 'decommission': {
          const decommissioned = decommissionInTx(ctx.tx, cmd, ctx.now);
          return {
            kind: 'decommission',
            identityId: decommissioned.identityId,
            decommissionedAt: decommissioned.decommissionedAt,
            records: decommissioned.records,
          };
        }
      }
    },
  },
});

/** Sealed operation tokens for Hosts transport storage. */
export const hostsTransportStorageOps = hostsTransportStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Verifies current deployment administrator authority off-Main against `core.sqlite`. */
export async function verifyCurrentDeploymentAdminOffMain(
  dataRoot: string,
  actor: Actor | undefined,
  now?: Date,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<HostsAdminAuthority> {
  if (!actor) {
    return { isDeploymentAdministrator: false, actorUserId: '' };
  }
  const facts = nanoHostTransportAdminFacts(actor);
  const result = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    hostsTransportStorageOps.verifyAdmin,
    {
      actor: facts,
      ...(now ? { nowIso: now.toISOString() } : {}),
    },
    options
  );
  return {
    isDeploymentAdministrator: result.authorized,
    actorUserId: result.userId,
    tokenId: result.tokenId,
  };
}

/** Verifies off-Main that the NanoHost extension database is open with all required tables. */
export async function isNanoHostStorageAvailableOffMain(
  dataRoot: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<boolean> {
  try {
    return await getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      hostsTransportStorageOps.available,
      { scope: 'nanohost' },
      options
    );
  } catch {
    return false;
  }
}

/** Reads one redacted NanoHost transport token off-Main. */
export async function getNanoHostTransportTokenOffMain(
  dataRoot: string,
  tokenId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostTransportTokenRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsTransportStorageOps.getToken,
    { tokenId },
    options
  );
}

/** Finds the Token that a call used, by its digest. Null when Core never issued it. */
export async function findNanoHostTransportTokenOffMain(
  dataRoot: string,
  tokenHash: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<string | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsTransportStorageOps.findToken,
    { tokenHash },
    options
  );
}

/** Lists all redacted NanoHost transport tokens off-Main. */
export async function listNanoHostTransportTokensOffMain(
  dataRoot: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostTransportTokenRecord[]> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsTransportStorageOps.listTokens,
    { scope: 'nanohost' },
    options
  );
}

/** Reads NanoHost integration identity enrollment state off-Main. */
export async function getNanoHostTransportIdentityOffMain(
  dataRoot: string,
  identityId: string,
  deploymentId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostTransportIdentitySnapshot | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsTransportStorageOps.getIdentity,
    { identityId, deploymentId },
    options
  );
}

/** Reads redacted token and issuance generation count off-Main before sink delivery. */
export async function getNanoHostTransportDeliveryOffMain(
  dataRoot: string,
  tokenId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostTransportDeliverySnapshot | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsTransportStorageOps.getDelivery,
    { tokenId },
    options
  );
}

/** Executes one NanoHost transport token/identity mutation off-Main on `nanohost` DB. */
export async function mutateNanoHostTransportOffMain(
  dataRoot: string,
  command: NanoHostLocalMutationInput,
  options?: {
    readonly caller?: StorageCaller | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number | undefined;
  }
): Promise<ControlNanoHostTransportResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    hostsTransportStorageOps.mutate,
    {
      command,
      caller: options?.caller ?? CORE_CALLER,
    },
    options
  );
  return value;
}

/** Persists one NanoHost transport audit event off-Main through the shared Entry audit operation. */
export async function recordNanoHostTransportAuditOffMain(
  dataRoot: string,
  audit: NanoHostAuditMutationInput
): Promise<void> {
  if (audit.kind === 'decommission-audit') {
    const resource = `nanohost-transport-identity:${audit.identityId}`;
    const auditEventId = deriveEntityId('aud', [
      'nanohost.transport.decommission',
      audit.deploymentId,
      audit.identityId,
      audit.decommissionedAt,
    ]);
    const decommissionedMs = Date.parse(audit.decommissionedAt);
    const eventNow = Number.isFinite(decommissionedMs)
      ? new Date(Math.max(Date.now(), decommissionedMs))
      : new Date();
    await recordServerAuditEventOnce(
      dataRoot,
      {
        auditEventId,
        action: 'nanohost.transport.decommission',
        actor: audit.actorUserId ? { kind: 'user', id: audit.actorUserId } : null,
        category: 'system',
        outcome: 'succeeded',
        severity: 'info',
        resource,
        summary: `NanoHost ${audit.identityId} decommissioned for deployment ${audit.deploymentId}; newly revoked ${audit.newlyRevokedCount} transport token${audit.newlyRevokedCount === 1 ? '' : 's'}; retained lineage count=${audit.retainedTokenCount}; lineage=${audit.tokenLineage || 'none'}.`,
        now: eventNow,
      },
      {
        action: 'nanohost.transport.decommission',
        resource,
        since: audit.decommissionedAt,
      }
    );
    return;
  }

  const { action, record, actorUserId, predecessor } = audit;
  if (action === 'nanohost.transport.rotate' && record.status === 'revoked') {
    const abortPredecessor =
      predecessor &&
      predecessor.tokenId === record.predecessorTokenId &&
      predecessor.ownerNanoHostIdentityId === record.ownerNanoHostIdentityId &&
      predecessor.deploymentId === record.deploymentId
        ? predecessor
        : undefined;
    await recordServerAuditEvent(dataRoot, {
      action,
      actor: actorUserId ? { kind: 'user', id: actorUserId } : null,
      category: 'system',
      outcome: 'failed',
      severity: 'warning',
      errorCode: 'nanohost_transport_rotate_failed',
      resource: `nanohost-transport-token:${record.tokenId}`,
      summary: `NanoHost ${record.ownerNanoHostIdentityId} rotation for deployment ${record.deploymentId} supplied no active replacement: predecessor ${record.predecessorTokenId ?? 'unavailable'} status=${abortPredecessor?.status ?? 'unavailable'}; successor ${record.tokenId} status=${record.status}. Requested by ${actorUserId ?? record.responsibleServerAdminActorId}. Existing enrollment or rotation recovery is required.`,
    });
    return;
  }

  const actorSuffix = actorUserId ? ` Requested by ${actorUserId}.` : '';
  let summary: string;
  switch (action) {
    case 'nanohost.transport.enroll':
      summary = `NanoHost ${record.ownerNanoHostIdentityId} enrolled with transport token ${record.tokenId} for deployment ${record.deploymentId}.${actorSuffix}`;
      break;
    case 'nanohost.transport.issue':
      summary = `NanoHost transport token ${record.tokenId} issued for ${record.ownerNanoHostIdentityId}.${actorSuffix}`;
      break;
    case 'nanohost.transport.revoke':
      summary = `NanoHost transport token ${record.tokenId} revoked.${actorSuffix}`;
      break;
    case 'nanohost.transport.rotate':
      summary = `NanoHost transport token ${record.predecessorTokenId ?? record.tokenId} rotated to ${record.tokenId}.${actorSuffix}`;
      break;
  }
  await recordServerAuditEvent(dataRoot, {
    action,
    actor: null,
    category: 'system',
    outcome: 'succeeded',
    severity: 'info',
    resource: `nanohost-transport-token:${record.tokenId}`,
    summary,
  });
}

interface NanoHostIdentityRow {
  readonly identity_id: string;
  readonly deployment_id: string;
  readonly status: string;
  readonly created_at: string;
  readonly decommissioned_at: string | null;
}

/** Read-only snapshot of NanoHost enrolments and transport tokens for restore reconciliation. */
export interface RestoreNanoHostCredentialsSnapshot {
  readonly identities: readonly NanoHostIdentityRow[];
  readonly tokens: readonly NanoHostTransportTokenRow[];
  readonly usableTokenIds: ReadonlySet<string>;
}

/** Result counts from reconciling NanoHost enrolments and transport tokens during whole-deployment restore. */
export interface ReconcileNanoHostCredentialsOnRestoreResult {
  readonly endedHostEnrolments: number;
  readonly endedHostTokens: number;
}

/** Reads NanoHost enrolments and transport tokens from one read-only NanoHost database. */
export function readNanoHostCredentialsForRestoreInTx(
  tx: StorageReadTx,
  now: Date
): RestoreNanoHostCredentialsSnapshot {
  const identities = tx.all<NanoHostIdentityRow>(
    `SELECT identity_id, deployment_id, status, created_at, decommissioned_at
     FROM nanohost_integration_identities`
  );
  const tokens = tx.all<NanoHostTransportTokenRow>(
    `SELECT token_id, token_hash, owner_nanohost_identity_id, token_type, scope, deployment_id,
            status, issued_at, expires_at, revoked_at, predecessor_token_id,
            rotation_overlap_expires_at, responsible_server_admin_actor_id,
            last_used_at, last_used_channel, last_used_source
     FROM nanohost_transport_tokens`
  );
  const usableTokenIds = new Set<string>();
  for (const row of tokens) {
    if (
      row.token_type === NANOHOST_TRANSPORT_TOKEN_TYPE &&
      row.scope === NANOHOST_TRANSPORT_TOKEN_SCOPE &&
      isIdentityActiveInTx(tx, row.owner_nanohost_identity_id, row.deployment_id) &&
      evaluateNanoHostTransportTokenUsability(
        {
          expiresAt: row.expires_at,
          rotationOverlapExpiresAt: row.rotation_overlap_expires_at,
          status: row.status,
        },
        now
      ).usable
    ) {
      usableTokenIds.add(row.token_id);
    }
  }
  return { identities, tokens, usableTokenIds };
}

/**
 * Reconciles NanoHost enrolments and transport tokens in a staged NanoHost database against the
 * replaced NanoHost snapshot. When `replaced` is null (unreadable or `--replaces none`), every
 * active enrolment is decommissioned and every non-revoked token is revoked (A-FLT-74).
 */
export function reconcileNanoHostCredentialsOnRestoreInTx(
  stagedTx: StorageWriteTx,
  replaced: RestoreNanoHostCredentialsSnapshot | null,
  now: Date
): ReconcileNanoHostCredentialsOnRestoreResult {
  const nowIso = now.toISOString();
  if (!replaced) {
    const endedHostTokens = stagedTx.run(
      `UPDATE nanohost_transport_tokens
       SET status = 'revoked', revoked_at = ?
       WHERE status <> 'revoked'`,
      nowIso
    ).changes;
    const endedHostEnrolments = stagedTx.run(
      `UPDATE nanohost_integration_identities
       SET status = 'decommissioned', decommissioned_at = ?
       WHERE status = 'active'`,
      nowIso
    ).changes;
    return { endedHostEnrolments, endedHostTokens };
  }

  const stagedSnapshot = readNanoHostCredentialsForRestoreInTx(stagedTx, now);
  const replacedIdentities = new Map(
    replaced.identities.map((row) => [`${row.identity_id}\0${row.deployment_id}`, row])
  );
  const replacedTokens = new Map(replaced.tokens.map((row) => [row.token_id, row]));

  let endedHostEnrolments = 0;
  for (const row of stagedSnapshot.identities) {
    if (row.status !== 'active') continue;
    const present = replacedIdentities.get(`${row.identity_id}\0${row.deployment_id}`);
    if (!present || present.status !== 'active') {
      stagedTx.run(
        `UPDATE nanohost_integration_identities
         SET status = 'decommissioned', decommissioned_at = ?
         WHERE identity_id = ? AND deployment_id = ? AND status = 'active'`,
        present?.decommissioned_at ?? nowIso,
        row.identity_id,
        row.deployment_id
      );
      endedHostEnrolments += 1;
    }
  }

  let endedHostTokens = 0;
  for (const row of stagedSnapshot.tokens) {
    const present = replacedTokens.get(row.token_id);
    const inForceOnBoth =
      stagedSnapshot.usableTokenIds.has(row.token_id) &&
      present !== undefined &&
      replaced.usableTokenIds.has(present.token_id) &&
      present.token_hash === row.token_hash &&
      present.owner_nanohost_identity_id === row.owner_nanohost_identity_id &&
      present.deployment_id === row.deployment_id &&
      isIdentityActiveInTx(stagedTx, row.owner_nanohost_identity_id, row.deployment_id);

    if (inForceOnBoth) {
      stagedTx.run(
        `UPDATE nanohost_transport_tokens
         SET status = ?,
             expires_at = ?,
             revoked_at = ?,
             rotation_overlap_expires_at = ?,
             last_used_at = ?,
             last_used_channel = ?,
             last_used_source = ?
         WHERE token_id = ?`,
        present.status,
        present.expires_at,
        present.revoked_at,
        present.rotation_overlap_expires_at,
        present.last_used_at,
        present.last_used_channel,
        present.last_used_source,
        row.token_id
      );
    } else if (row.status !== 'revoked') {
      stagedTx.run(
        `UPDATE nanohost_transport_tokens
         SET status = 'revoked', revoked_at = ?
         WHERE token_id = ?`,
        present?.revoked_at ?? nowIso,
        row.token_id
      );
      endedHostTokens += 1;
    }
  }

  return { endedHostEnrolments, endedHostTokens };
}
