import type { ProductOperation } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import {
  type ApiOperationId,
  OPERATION_METADATA,
  type OperationMetadata,
} from '@openkit/protocol/operations';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { evaluatePolicyKernel, type ProductPolicyInput } from '../policy/workspace-access.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';
import {
  type ControlAccessTokenIssuerRef,
  ControlAccessTokenIssuerRefSchema,
  type ControlAccessTokenPrincipalRef,
  ControlAccessTokenPrincipalRefSchema,
  type ControlAccessTokenRunSubject,
  ControlAccessTokenRunSubjectSchema,
  evaluateOpenKitAccessTokenUsability,
  normalizeOpenKitAccessTokenScope,
  type OpenKitAccessTokenScope,
  type OpenKitAccessTokenStatus,
} from './access-token.js';
import type {
  ControlAccessTokenLifecycle,
  ControlAccessTokenLifecycleResult,
} from './access-token-lifecycle-codecs.js';
import {
  accessTokenActor,
  type CurrentDeploymentAdminAuthority,
  DeploymentAdminRequiredError,
  type InsertOpenKitAccessTokenRecordInput,
  type OpenKitAccessTokenRecord,
  type PreparedOpenKitAccessTokenRotationInput,
  type PreparedOpenKitAccessTokenRotationResult,
  type VerifiedOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { auditAuthenticationFromActor } from './audit-attribution.js';
import { isCanonicalUserActiveInTx } from './canonical-user-records.js';
import type { Actor } from './identity.js';
import { credentialLimits, entryClasses } from './operation-access.js';

const DEFAULT_SERVER_ADMIN_TOKEN_SETTING_KEY_PREFIX = 'auth.default_server_admin_token.';
const DefaultServerAdminTokenV1Schema = z.object({ tokenId: z.string().min(1) }).strip();

const ROTATION_FAMILY_CTE = `WITH RECURSIVE rotation_family(token_id) AS (
  SELECT token_id FROM openkit_access_tokens WHERE token_id = ?
  UNION
  SELECT adjacent.token_id FROM rotation_family AS family
  JOIN openkit_access_tokens AS current ON current.token_id = family.token_id
  JOIN openkit_access_tokens AS adjacent
    ON adjacent.predecessor_token_id = current.token_id
    OR adjacent.token_id = current.predecessor_token_id
)`;

const BOOTSTRAP_AUTHORITY_SQL = `SELECT t.token_id AS tokenId, t.owner_user_id AS ownerUserId
  FROM openkit_access_tokens t JOIN audit_events a ON a.resource = 'auth-token:' || t.token_id
  WHERE a.action = 'auth.bootstrap.consume' AND a.outcome = 'succeeded' AND t.scope = 'server-admin'
  LIMIT 2`;

interface OpenKitAccessTokenRow {
  schemaVersion: unknown;
  token_id: string;
  token_hash: string;
  owner_user_id: string;
  issuer_ref_json: string | null;
  principal_ref_json: string | null;
  run_subject_json: string | null;
  scope: OpenKitAccessTokenScope;
  workspace_ids_json: string;
  status: OpenKitAccessTokenStatus;
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
  predecessor_token_id: string | null;
  rotated_grace_expires_at: string | null;
  last_used_at: string | null;
  last_used_channel: string | null;
  last_used_source: string | null;
}

type PresentControlFacts<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** Projects validated wire facts to exact optional owner inputs without retaining undefined keys. */
export function presentControlFacts<const T extends object>(input: T): PresentControlFacts<T> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  ) as PresentControlFacts<T>;
}

function defaultServerAdminTokenSettingKey(ownerUserId: string): string {
  return `${DEFAULT_SERVER_ADMIN_TOKEN_SETTING_KEY_PREFIX}${ownerUserId}`;
}

function parseIssuerRef(value: string | null | undefined): ControlAccessTokenIssuerRef | null {
  if (value == null) return null;
  try {
    const parsed = ControlAccessTokenIssuerRefSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseWorkspaceIdsV1(value: string): string[] {
  const parsed = JSON.parse(value) as unknown;
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string')
    : [];
}

function readOpenKitAccessTokenRow(row: OpenKitAccessTokenRow): OpenKitAccessTokenRecord {
  return readRetainedV1(row, () => ({
    expiresAt: row.expires_at,
    issuedAt: row.issued_at,
    lastUsedAt: row.last_used_at,
    lastUsedChannel: row.last_used_channel,
    lastUsedSource: row.last_used_source,
    ownerUserId: row.owner_user_id,
    issuerRef: parseIssuerRef(row.issuer_ref_json),
    runSubject:
      row.run_subject_json == null
        ? null
        : ControlAccessTokenRunSubjectSchema.parse(JSON.parse(row.run_subject_json)),
    principalRef:
      row.principal_ref_json === null
        ? null
        : ControlAccessTokenPrincipalRefSchema.parse(JSON.parse(row.principal_ref_json)),
    predecessorTokenId: row.predecessor_token_id,
    revokedAt: row.revoked_at,
    rotatedGraceExpiresAt: row.rotated_grace_expires_at,
    scope: row.scope,
    status: row.status,
    tokenId: row.token_id,
    workspaceIds: parseWorkspaceIdsV1(row.workspace_ids_json),
  }));
}

/** Reads one redacted OpenKit access-token record inside an off-Main storage transaction. */
export function getOpenKitAccessTokenRecordInTx(
  tx: StorageReadTx,
  tokenId: string
): OpenKitAccessTokenRecord | null {
  const row = tx.get<OpenKitAccessTokenRow>(
    'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens WHERE token_id = ?',
    tokenId
  );
  return row ? readOpenKitAccessTokenRow(row) : null;
}

/** Lists all redacted OpenKit access-token records inside an off-Main storage transaction. */
export function listOpenKitAccessTokenRecordsInTx(tx: StorageReadTx): OpenKitAccessTokenRecord[] {
  const rows = tx.all<OpenKitAccessTokenRow>(
    'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens ORDER BY issued_at DESC, token_id DESC'
  );
  return rows.map(readOpenKitAccessTokenRow);
}

/** Lists server-admin tokens owned by one user inside an off-Main storage transaction. */
export function listOwnedServerAdminTokenRecordsInTx(
  tx: StorageReadTx,
  ownerUserId: string
): OpenKitAccessTokenRecord[] {
  const rows = tx.all<OpenKitAccessTokenRow>(
    `SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens
     WHERE owner_user_id = ? AND scope = 'server-admin'
     ORDER BY issued_at DESC, token_id DESC`,
    ownerUserId
  );
  return rows.map(readOpenKitAccessTokenRow);
}

/** Reads the stored per-user default server-admin token id inside an off-Main storage transaction. */
export function readDefaultServerAdminTokenIdInTx(
  tx: StorageReadTx,
  ownerUserId: string
): string | null {
  const row = tx.get<{ schemaVersion: unknown; value: string }>(
    'SELECT schema_version AS schemaVersion, value FROM server_settings WHERE key = ?',
    defaultServerAdminTokenSettingKey(ownerUserId)
  );
  if (!row) return null;
  return readRetainedV1(row, () => {
    try {
      const parsed = DefaultServerAdminTokenV1Schema.safeParse(JSON.parse(row.value));
      return parsed.success ? parsed.data.tokenId : null;
    } catch {
      return null;
    }
  });
}

/** Walks current native token lineage inside an off-Main storage transaction. */
export function readCurrentOpenKitAccessTokenLineageInTx(
  tx: StorageReadTx,
  token: OpenKitAccessTokenRecord,
  now = new Date()
): { issuers: OpenKitAccessTokenRecord[]; terminalUserId: string | null } | null {
  if (token.runSubject || (token.scope === 'user' && !token.principalRef)) return null;
  if (token.principalRef?.delegation) {
    if (token.scope !== 'server-admin' || token.principalRef.id !== token.tokenId) return null;
  } else if (token.principalRef) {
    const root = getOpenKitAccessTokenRecordInTx(tx, token.principalRef.id);
    if (
      token.scope === 'server-admin' ||
      !root ||
      root.principalRef?.id !== token.principalRef.id ||
      root.ownerUserId !== token.ownerUserId
    ) {
      return null;
    }
  }
  const issuers: OpenKitAccessTokenRecord[] = [];
  const visited = new Set<string>();
  let current = token;
  let delegatedOwner: string | null = null;
  for (let depth = 0; depth < 64; depth++) {
    if (
      visited.has(current.tokenId) ||
      !isCanonicalUserActiveInTx(tx, current.ownerUserId) ||
      !evaluateOpenKitAccessTokenUsability(current, now).usable
    ) {
      return null;
    }
    visited.add(current.tokenId);
    if (current.principalRef?.delegation === 'operations') {
      if (current.scope !== 'server-admin' || current.principalRef.id !== current.tokenId) {
        return null;
      }
      delegatedOwner = current.ownerUserId;
    }
    const issuer = current.issuerRef;
    if (!issuer) {
      if (delegatedOwner) return { issuers, terminalUserId: delegatedOwner };
      return token.principalRef ? null : { issuers, terminalUserId: null };
    }
    if (issuer.kind === 'user') {
      return isCanonicalUserActiveInTx(tx, issuer.id)
        ? { issuers, terminalUserId: issuer.id }
        : null;
    }
    const next = getOpenKitAccessTokenRecordInTx(tx, issuer.id);
    if (!next) return null;
    issuers.push(next);
    current = next;
  }
  return null;
}

/** Resolves the non-secret server-admin token id granting session derived admin authority in tx. */
export function resolveSessionDeploymentAdminTokenIdInTx(
  tx: StorageReadTx,
  ownerUserId: string,
  now = new Date()
): string | null {
  if (!isCanonicalUserActiveInTx(tx, ownerUserId)) return null;
  const usable = listOwnedServerAdminTokenRecordsInTx(tx, ownerUserId).filter(
    (token) =>
      evaluateOpenKitAccessTokenUsability(token, now).usable &&
      readCurrentOpenKitAccessTokenLineageInTx(tx, token, now) !== null
  );
  if (usable.length === 0) return null;
  const stored = readDefaultServerAdminTokenIdInTx(tx, ownerUserId);
  if (stored && usable.some((token) => token.tokenId === stored)) {
    return stored;
  }
  return usable[0]?.tokenId ?? null;
}

/** Rechecks current deployment-administrator authority inside an off-Main storage transaction. */
export function requireCurrentDeploymentAdminInTx(
  tx: StorageReadTx,
  actor: Actor | undefined,
  now = new Date()
): CurrentDeploymentAdminAuthority {
  if (!actor || !isCanonicalUserActiveInTx(tx, actor.userId)) {
    throw new DeploymentAdminRequiredError();
  }
  if (actor.kind === 'local') {
    return { tokenId: null, userId: actor.userId };
  }
  if (actor.kind === 'session') {
    const tokenId = actor.adminTokenId
      ? resolveSessionDeploymentAdminTokenIdInTx(tx, actor.userId, now)
      : null;
    if (tokenId) {
      return { tokenId, userId: actor.userId };
    }
    throw new DeploymentAdminRequiredError();
  }
  const token = actor.tokenId ? getOpenKitAccessTokenRecordInTx(tx, actor.tokenId) : null;
  if (
    token?.ownerUserId === actor.userId &&
    token.scope === 'server-admin' &&
    actor.tokenScope === 'server-admin' &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readCurrentOpenKitAccessTokenLineageInTx(tx, token, now) !== null
  ) {
    return { tokenId: token.tokenId, userId: actor.userId };
  }
  throw new DeploymentAdminRequiredError();
}

/** Boolean wrapper over `requireCurrentDeploymentAdminInTx`. */
export function isCurrentDeploymentAdministratorInTx(
  tx: StorageReadTx,
  actor: Actor,
  now = new Date()
): boolean {
  try {
    requireCurrentDeploymentAdminInTx(tx, actor, now);
    return true;
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) return false;
    throw error;
  }
}

/** Rechecks current presented session or bearer token usability inside a storage transaction. */
export function isUsablePresentedCredentialInTx(
  tx: StorageReadTx,
  actor: Actor,
  now = new Date()
): boolean {
  if (actor.kind === 'session' && actor.sessionId) {
    const row = tx.get<{ userId: string; expiresAt: number }>(
      'SELECT user_id AS userId, expires_at AS expiresAt FROM session WHERE id = ?',
      actor.sessionId
    );
    return (
      row?.userId === actor.userId &&
      row.expiresAt > now.getTime() &&
      isCanonicalUserActiveInTx(tx, actor.userId)
    );
  }
  if (actor.kind !== 'token') return true;
  if (!actor.tokenId || !actor.tokenScope) return false;
  if (!isCanonicalUserActiveInTx(tx, actor.userId)) return false;
  const token = getOpenKitAccessTokenRecordInTx(tx, actor.tokenId);
  return (
    token?.ownerUserId === actor.userId &&
    token.scope === actor.tokenScope &&
    (actor.tokenWorkspaceIds ?? []).every((id) => token.workspaceIds.includes(id)) &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readCurrentOpenKitAccessTokenLineageInTx(tx, token, now) !== null
  );
}

/** Resolves current access-token actor attribution inside an off-Main storage transaction. */
export function currentAccessTokenActorInTx(tx: StorageReadTx, actor: Actor) {
  const token =
    actor.kind === 'token' && actor.tokenId
      ? getOpenKitAccessTokenRecordInTx(tx, actor.tokenId)
      : null;
  if (!token || token.ownerUserId !== actor.userId) {
    throw new Error('Access-token attribution requires the current owner.');
  }
  return accessTokenActor(token);
}

/** Inserts and reads back one hash-only access-token record inside an off-Main write transaction. */
export function insertOpenKitAccessTokenRecordInTx(
  tx: StorageWriteTx,
  input: InsertOpenKitAccessTokenRecordInput
): OpenKitAccessTokenRecord {
  const runSubject: ControlAccessTokenRunSubject | null = input.runSubject
    ? ControlAccessTokenRunSubjectSchema.parse(input.runSubject)
    : null;
  if (runSubject) {
    if (
      input.scope !== 'workspace' ||
      input.workspaceIds.length !== 0 ||
      input.principalRef ||
      input.ownerUserId !== runSubject.responsibleUserId ||
      input.issuerRef?.kind !== 'user' ||
      input.issuerRef.id !== runSubject.responsibleUserId
    ) {
      throw new Error('Invalid run credential binding.');
    }
  }
  const binding = runSubject
    ? { scope: 'workspace' as const, workspaceIds: [] }
    : normalizeOpenKitAccessTokenScope(input.scope, input.workspaceIds);
  const issuerRef =
    input.issuerRef == null ? null : ControlAccessTokenIssuerRefSchema.parse(input.issuerRef);
  const principalRef =
    input.principalRef == null
      ? null
      : ControlAccessTokenPrincipalRefSchema.parse(input.principalRef);
  if (principalRef && binding.scope === 'server-admin') {
    throw new Error('MCP clients cannot administer the Server.');
  }
  tx.run(
    `INSERT INTO openkit_access_tokens (
        token_id,
        token_hash,
        owner_user_id,
        scope,
        schema_version,
        workspace_ids_json,
        status,
        issued_at,
        expires_at,
        predecessor_token_id,
        issuer_ref_json,
        principal_ref_json, run_subject_json
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
    input.tokenId,
    input.tokenHash,
    input.ownerUserId,
    binding.scope,
    writeRetainedV1({}).schemaVersion,
    JSON.stringify(binding.workspaceIds),
    input.issuedAt,
    input.expiresAt,
    input.predecessorTokenId ?? null,
    issuerRef === null ? null : JSON.stringify(issuerRef),
    principalRef === null ? null : JSON.stringify(principalRef),
    runSubject === null ? null : JSON.stringify(runSubject)
  );
  const record = getOpenKitAccessTokenRecordInTx(tx, input.tokenId);
  if (!record) {
    throw new Error(`OpenKit access token record was not created: ${input.tokenId}`);
  }
  return record;
}

/** Revokes one OpenKit access-token rotation family immediately inside an off-Main write tx. */
export function revokeOpenKitAccessTokenRecordInTx(
  tx: StorageWriteTx,
  tokenId: string,
  now = new Date()
): OpenKitAccessTokenRecord | null {
  const row = tx.get<{ schemaVersion: unknown }>(
    'SELECT schema_version AS schemaVersion FROM openkit_access_tokens WHERE token_id = ?',
    tokenId
  );
  if (!row) return null;
  return readRetainedV1(row, () => {
    const rows = tx.all<OpenKitAccessTokenRow>(
      `${ROTATION_FAMILY_CTE}
      SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens
      WHERE token_id IN (SELECT token_id FROM rotation_family)`,
      tokenId
    );
    const records = rows.map(readOpenKitAccessTokenRow);
    const selected = records.find((record) => record.tokenId === tokenId);
    if (
      !selected ||
      records.some(
        (record) =>
          record.ownerUserId !== selected.ownerUserId ||
          record.scope !== selected.scope ||
          (selected.scope !== 'server-admin' &&
            record.principalRef?.id !== selected.principalRef?.id)
      )
    ) {
      throw new Error('Access-token rotation family is inconsistent.');
    }
    tx.run(
      `${ROTATION_FAMILY_CTE}
      UPDATE openkit_access_tokens
      SET status = 'revoked', revoked_at = ?
      WHERE token_id IN (SELECT token_id FROM rotation_family) AND status != 'revoked'`,
      tokenId,
      now.toISOString()
    );
    return getOpenKitAccessTokenRecordInTx(tx, tokenId);
  });
}

/** Rotates one active OpenKit access token inside an off-Main write transaction. */
export function rotateOpenKitAccessTokenRecordInTx(
  tx: StorageWriteTx,
  tokenId: string,
  input: PreparedOpenKitAccessTokenRotationInput
): PreparedOpenKitAccessTokenRotationResult | null {
  const predecessor = getOpenKitAccessTokenRecordInTx(tx, tokenId);
  const current = predecessor?.principalRef?.delegation
    ? { ...predecessor, principalRef: null }
    : predecessor;
  const now = input.now ?? new Date();
  if (
    !current ||
    current.status !== 'active' ||
    !evaluateOpenKitAccessTokenUsability(
      {
        expiresAt: current.expiresAt,
        rotatedGraceExpiresAt: current.rotatedGraceExpiresAt,
        status: current.status,
      },
      now
    ).usable
  ) {
    return null;
  }
  const graceExpiresAt = new Date(now.getTime() + input.graceSeconds * 1000).toISOString();
  tx.run(
    `UPDATE openkit_access_tokens
     SET status = 'rotated', rotated_grace_expires_at = ?
     WHERE token_id = ?`,
    graceExpiresAt,
    tokenId
  );
  const record = insertOpenKitAccessTokenRecordInTx(tx, {
    ...input.successor,
    issuedAt: now.toISOString(),
    expiresAt: current.expiresAt,
    ownerUserId: current.ownerUserId,
    predecessorTokenId: current.tokenId,
    issuerRef: current.issuerRef,
    principalRef: current.principalRef,
    scope: current.scope,
    workspaceIds: current.workspaceIds,
  });
  const rotatedRecord = getOpenKitAccessTokenRecordInTx(tx, tokenId);
  if (!rotatedRecord) {
    throw new Error(`OpenKit access token record was not rotated: ${tokenId}`);
  }
  return { tokenId: input.successor.tokenId, record, rotatedRecord };
}

/** Persists one owned usable server-admin token as the user's explicit default inside a write tx. */
export function setDefaultServerAdminTokenIdInTx(
  tx: StorageWriteTx,
  ownerUserId: string,
  tokenId: string,
  now = new Date()
): boolean {
  const token = getOpenKitAccessTokenRecordInTx(tx, tokenId);
  if (
    !token ||
    token.ownerUserId !== ownerUserId ||
    token.scope !== 'server-admin' ||
    !evaluateOpenKitAccessTokenUsability(token, now).usable ||
    !readCurrentOpenKitAccessTokenLineageInTx(tx, token, now)
  ) {
    return false;
  }
  readDefaultServerAdminTokenIdInTx(tx, ownerUserId);
  tx.run(
    `INSERT INTO server_settings (key, value, updated_at, schema_version)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, schema_version = excluded.schema_version`,
    defaultServerAdminTokenSettingKey(ownerUserId),
    JSON.stringify({ tokenId }),
    now.toISOString(),
    writeRetainedV1({}).schemaVersion
  );
  return true;
}

/** Revokes every active or rotation-grace token owned by a disabled user inside a write tx. */
export function revokeUserAccessTokensInTx(
  tx: StorageWriteTx,
  userId: string,
  disabledAt: string
): void {
  tx.run(
    `UPDATE openkit_access_tokens
     SET status = 'revoked', revoked_at = ?
     WHERE owner_user_id = ? AND status IN ('active', 'rotated')`,
    disabledAt,
    userId
  );
}

/** Verifies hash proof and current authority inside a Core write tx, recording last-used or revoked-presentation audit. */
export function verifyAndRecordOpenKitAccessTokenUseInTx(
  tx: StorageWriteTx,
  input: {
    readonly expectedHash: string;
    readonly now?: string | undefined;
    readonly channel?: string | null | undefined;
    readonly source?: string | null | undefined;
  }
): VerifiedOpenKitAccessTokenRecord | null {
  const row = tx.get<OpenKitAccessTokenRow>(
    'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens WHERE token_hash = ?',
    input.expectedHash
  );
  if (!row || row.token_hash !== input.expectedHash) return null;
  return readRetainedV1(row, () => {
    const now = input.now ? new Date(input.now) : new Date();
    const record = readOpenKitAccessTokenRow(row);
    const usability = evaluateOpenKitAccessTokenUsability(
      {
        expiresAt: row.expires_at,
        rotatedGraceExpiresAt: row.rotated_grace_expires_at,
        status: row.status,
      },
      now
    );
    if (!usability.usable) {
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          workspaceId: null,
          action: 'auth.revoked-credential-presented',
          actor: null,
          authentication: { credentialKind: 'token', credentialId: row.token_id },
          resource: `access-token:${row.token_id}`,
          outcome: 'denied',
          severity: 'warning',
          now,
          summary: JSON.stringify({
            tokenId: row.token_id,
            scope: row.scope,
            status: usability.reason,
            source: input.source ?? 'unknown',
          }),
        })
      );
      return null;
    }
    if (!isCanonicalUserActiveInTx(tx, row.owner_user_id)) return null;
    if (record.runSubject) {
      revokeOpenKitAccessTokenRecordInTx(tx, record.tokenId, now);
      return null;
    }
    if (!readCurrentOpenKitAccessTokenLineageInTx(tx, record, now)) return null;
    tx.run(
      `UPDATE openkit_access_tokens
       SET last_used_at = ?, last_used_channel = ?, last_used_source = ?
       WHERE token_id = ?`,
      now.toISOString(),
      input.channel ?? null,
      input.source ?? null,
      row.token_id
    );
    return getOpenKitAccessTokenRecordInTx(tx, row.token_id);
  });
}

/** Reads bootstrap ceremony ownership inside an off-Main storage transaction. */
export function readBootstrapAuthorityInTx(
  tx: StorageReadTx,
  actor: Actor
): { owner: boolean; bootstrap: boolean } {
  const original = tx.all<{ tokenId: string; ownerUserId: string }>(BOOTSTRAP_AUTHORITY_SQL);
  const bootstrap = original.length === 1 ? original[0] : undefined;
  return {
    owner: bootstrap?.ownerUserId === actor.userId,
    bootstrap: Boolean(bootstrap && bootstrap.tokenId === actor.tokenId),
  };
}

/** Checks operations-delegation target eligibility inside an off-Main storage transaction. */
export function eligibleDelegationTargetInTx(
  tx: StorageReadTx,
  actor: Actor,
  target: OpenKitAccessTokenRecord,
  enabled: boolean,
  now = new Date()
): boolean {
  return (
    target.ownerUserId === actor.userId &&
    target.scope === 'server-admin' &&
    !target.runSubject &&
    (!target.principalRef || target.principalRef.delegation === 'operations') &&
    (!enabled ||
      (target.status === 'active' &&
        Boolean(readCurrentOpenKitAccessTokenLineageInTx(tx, target, now))))
  );
}

/** Updates operations delegation on one server-admin token inside an off-Main write transaction. */
export function setOperationsDelegationInTx(
  tx: StorageWriteTx,
  actor: Actor,
  tokenId: string,
  enabled: boolean,
  now = new Date()
): boolean {
  const target = getOpenKitAccessTokenRecordInTx(tx, tokenId);
  if (!target || !eligibleDelegationTargetInTx(tx, actor, target, enabled, now)) return false;
  const binding: ControlAccessTokenPrincipalRef | null = enabled
    ? { kind: 'integration', id: target.tokenId, delegation: 'operations' }
    : null;
  tx.run(
    'UPDATE openkit_access_tokens SET principal_ref_json = ? WHERE token_id = ?',
    binding ? JSON.stringify(binding) : null,
    tokenId
  );
  return true;
}

/** Checks credential entry ceilings for one operation inside an off-Main Core transaction. */
export function permitsNativeEntryInTx(
  tx: StorageReadTx,
  actor: Actor,
  operation: ApiOperationId,
  input: Readonly<Record<string, unknown>> = {},
  ceremony?: { owner: boolean; bootstrap: boolean }
): boolean {
  const metadata = Object.hasOwn(OPERATION_METADATA, operation)
    ? (OPERATION_METADATA as Readonly<Record<string, OperationMetadata>>)[operation]
    : null;
  if (!metadata || metadata.binding === 'native') return false;
  const source =
    actor.kind === 'token' && actor.tokenId
      ? getOpenKitAccessTokenRecordInTx(tx, actor.tokenId)
      : null;
  const ceilings = entryClasses({
    operationId: operation,
    policyOperation: metadata.policyOperation,
    input,
    actor,
    modelRole: null,
    principal: actor.tokenId ?? actor.userId,
    delegated:
      source?.principalRef?.delegation === 'operations' && source.ownerUserId === actor.userId,
    ...(ceremony ? { ceremony } : {}),
  });
  if (ceilings.length === 0) return true;
  try {
    return (
      evaluatePolicyKernel({
        principal: actor.tokenId ?? actor.userId,
        operation: metadata.policyOperation as ProductOperation,
        ceilings,
      }).effect === 'allow'
    );
  } catch {
    return false;
  }
}

function currentServerAuthorEligibilityInTx(
  tx: StorageReadTx,
  humanId: string,
  now: Date
): boolean {
  const row = tx.get<{ kind: string }>('SELECT kind FROM users WHERE id = ?', humanId);
  if (!row || !['local', 'human'].includes(row.kind)) return false;
  return (
    isCanonicalUserActiveInTx(tx, humanId) &&
    (row.kind === 'local' || resolveSessionDeploymentAdminTokenIdInTx(tx, humanId, now) !== null)
  );
}

function buildCoreAuthInputInTx(
  tx: StorageReadTx,
  actor: Actor,
  target:
    | { readonly kind: 'user'; readonly userId?: string }
    | { readonly kind: 'server'; readonly family?: string | undefined },
  operation: string,
  mutating: boolean,
  now: Date
): ProductPolicyInput {
  const administrator = isCurrentDeploymentAdministratorInTx(tx, actor, now);
  const currentTarget =
    target.kind === 'user'
      ? {
          kind: 'user' as const,
          ...(target.userId !== undefined ? { userId: target.userId } : {}),
          active: isCanonicalUserActiveInTx(tx, target.userId ?? actor.userId),
          ...(target.userId === undefined && actor.selfMemoryAccess
            ? { memory: actor.selfMemoryAccess }
            : {}),
        }
      : target;
  return {
    facts: {
      userId: actor.userId,
      activeUser: isCanonicalUserActiveInTx(tx, actor.userId),
      administrator,
      credential: {
        kind: actor.kind,
        current: isUsablePresentedCredentialInTx(tx, actor, now),
        ...credentialLimits(actor),
      },
    },
    target: currentTarget,
    operation,
    mutating,
  };
}

/** Evaluates current server- or user-scoped Policy Kernel authorization inside an off-Main Core tx. */
export function evaluateCoreAuthorizationInTx(
  tx: StorageReadTx,
  actor: Actor,
  target:
    | { readonly kind: 'user'; readonly userId?: string }
    | { readonly kind: 'server'; readonly family?: string | undefined },
  operation: string,
  mutating = false,
  now = new Date()
): PolicyDecision {
  const input = buildCoreAuthInputInTx(tx, actor, target, operation, mutating, now);
  const token =
    actor.kind === 'token' && actor.tokenId
      ? getOpenKitAccessTokenRecordInTx(tx, actor.tokenId)
      : null;

  const userKernel = evaluatePolicyKernel(input);
  let decision: PolicyDecision = userKernel;

  if (token?.principalRef && !token.principalRef.delegation) {
    const lineage = readCurrentOpenKitAccessTokenLineageInTx(tx, token, now);
    const issuerChain = lineage?.terminalUserId
      ? [
          ...lineage.issuers.map((issuer) => ({
            principal: accessTokenActor(issuer),
            active:
              isCanonicalUserActiveInTx(tx, issuer.ownerUserId) &&
              evaluateOpenKitAccessTokenUsability(issuer, now).usable,
            kernel: evaluatePolicyKernel(
              buildCoreAuthInputInTx(
                tx,
                {
                  kind: 'token',
                  userId: issuer.ownerUserId,
                  tokenId: issuer.tokenId,
                  tokenScope: issuer.scope,
                  tokenWorkspaceIds: issuer.workspaceIds,
                },
                target,
                operation,
                mutating,
                now
              )
            ),
          })),
          (() => {
            const issuerUserId = lineage.terminalUserId!;
            const current = buildCoreAuthInputInTx(
              tx,
              { kind: 'session', userId: issuerUserId },
              target,
              operation,
              mutating,
              now
            );
            return {
              principal: { kind: 'user' as const, id: issuerUserId },
              active: isCanonicalUserActiveInTx(tx, issuerUserId),
              kernel: evaluatePolicyKernel({
                ...current,
                facts: {
                  ...current.facts,
                  administrator: currentServerAuthorEligibilityInTx(tx, issuerUserId, now),
                  credential: {
                    kind: 'retained-author' as const,
                    current: isCanonicalUserActiveInTx(tx, issuerUserId),
                    workspaceBound: true,
                    readOnly: false,
                  },
                },
              }),
            };
          })(),
        ]
      : null;

    decision = evaluatePolicyKernel({
      binding: {
        principal: {
          kind: 'integration',
          id: token.principalRef.id,
          responsibleUserId: token.ownerUserId,
        },
        principalOwnerUserId: token.ownerUserId,
        token,
      },
      operation,
      target: input.target,
      native: { workspaceScoped: false, mutating },
      userKernel,
      issuerChain,
    });
  }

  if (target.kind === 'server' && decision.effect !== 'allow' && !input.facts.administrator) {
    throw new DeploymentAdminRequiredError();
  }
  return decision;
}

function accessTokenLifecycleActorSuffix(actor: Actor | undefined): string {
  if (!actor?.userId) return '';
  if (actor.kind === 'session' && actor.adminTokenId) {
    return ` Requested by ${actor.userId} using derived admin ${actor.adminTokenId}.`;
  }
  if (actor.kind === 'token' && actor.tokenId) {
    return ` Requested by ${actor.userId} using presented admin ${actor.tokenId}.`;
  }
  return ` Requested by ${actor.userId}.`;
}

function recordTokenLifecycleAuditInTx(
  tx: StorageWriteTx,
  action: 'auth.token.issue' | 'auth.token.revoke' | 'auth.token.rotate',
  record: OpenKitAccessTokenRecord,
  actor: Actor,
  now: Date
): void {
  const actorSuffix = accessTokenLifecycleActorSuffix(actor);
  let summary: string;
  switch (action) {
    case 'auth.token.issue':
      summary = `Access token ${record.tokenId} issued with ${record.scope} scope for ${record.ownerUserId}.${actorSuffix}`;
      break;
    case 'auth.token.revoke':
      summary = `Access token ${record.tokenId} revoked.${actorSuffix}`;
      break;
    case 'auth.token.rotate':
      summary = `Access token ${record.predecessorTokenId ?? record.tokenId} rotated to ${record.tokenId}.${actorSuffix}`;
      break;
  }
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: null,
      action,
      category: 'system',
      actor:
        actor.kind === 'token'
          ? { kind: 'integration', id: actor.tokenId!, responsibleUserId: actor.userId }
          : { kind: 'user', id: actor.userId },
      authentication: auditAuthenticationFromActor(actor),
      outcome: 'succeeded',
      resource: `auth-token:${record.tokenId}`,
      severity: 'info',
      now,
      summary,
    })
  );
}

/**
 * Repeats current Core authority, validates preconditions before any write, then applies the
 * access-token lifecycle mutation and its audit record atomically in one Core write transaction.
 */
export function applyControlAccessTokenLifecycleInTx(
  tx: StorageWriteTx,
  input: ControlAccessTokenLifecycle,
  options: {
    readonly now?: Date | undefined;
    readonly verifiedOwnerWorkspaceIds?: readonly string[] | undefined;
  } = {}
): ControlAccessTokenLifecycleResult {
  const now = options.now ?? new Date();
  const actor = presentControlFacts(input.actor);
  const operation = {
    issue: 'token.create',
    rotate: 'token.rotate',
    revoke: 'credential.revoke',
    delegation: 'token.set-delegation',
  } as const;

  if (
    !permitsNativeEntryInTx(
      tx,
      actor,
      operation[input.kind],
      input.kind === 'issue' ? { scope: input.scope, forMcpClient: input.forMcpClient } : {},
      input.kind === 'delegation' ? readBootstrapAuthorityInTx(tx, actor) : undefined
    )
  ) {
    return { kind: 'denied', code: 'core.auth.scope_forbidden' };
  }

  const target =
    input.kind === 'revoke' &&
    getOpenKitAccessTokenRecordInTx(tx, input.tokenId)?.ownerUserId === input.actor.userId
      ? ({ kind: 'user' } as const)
      : ({ kind: 'server' } as const);

  try {
    if (
      evaluateCoreAuthorizationInTx(tx, actor, target, 'api.call', true, now).effect !== 'allow'
    ) {
      return { kind: 'denied', code: WORKSPACE_ACCESS_DENIED.code };
    }
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) {
      return { kind: 'denied', code: 'deployment_admin_required' };
    }
    return { kind: 'denied', code: WORKSPACE_ACCESS_DENIED.code };
  }

  if (input.kind === 'delegation') {
    if (!setOperationsDelegationInTx(tx, actor, input.tokenId, input.enabled, now)) {
      return { kind: 'denied', code: 'core.auth.scope_forbidden' };
    }
    const auditActor =
      actor.kind === 'token'
        ? currentAccessTokenActorInTx(tx, actor)
        : { kind: 'user' as const, id: actor.userId };
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId: null,
        action: input.enabled ? 'auth.token.delegation.grant' : 'auth.token.delegation.revoke',
        category: 'system',
        actor: auditActor,
        authentication: auditAuthenticationFromActor(actor),
        outcome: 'succeeded',
        resource: `auth-token:${input.tokenId}`,
        severity: 'info',
        now,
        summary: input.enabled
          ? `Operations delegation granted for ${input.tokenId}.`
          : `Operations delegation revoked for ${input.tokenId}.`,
      })
    );
    return { kind: 'delegation', tokenId: input.tokenId, enabled: input.enabled };
  }

  if (input.kind === 'issue') {
    if (!isCanonicalUserActiveInTx(tx, input.ownerUserId)) {
      return { kind: 'denied', code: 'access_token_owner_invalid' };
    }
    if (input.workspaceIds.length > 0) {
      const verified = new Set(options.verifiedOwnerWorkspaceIds ?? []);
      if (input.workspaceIds.some((id) => !verified.has(id))) {
        return { kind: 'denied', code: 'core.auth.scope_forbidden' };
      }
    }
    const record = insertOpenKitAccessTokenRecordInTx(tx, {
      ...input.token,
      ownerUserId: input.ownerUserId,
      principalRef:
        input.forMcpClient || input.scope === 'user' || actor.kind === 'token'
          ? { kind: 'integration', id: input.token.tokenId }
          : null,
      issuerRef: ControlAccessTokenIssuerRefSchema.parse(
        input.actor.kind === 'token'
          ? { kind: 'token', id: input.actor.tokenId }
          : { kind: 'user', id: input.actor.userId }
      ),
      scope: input.scope,
      workspaceIds: input.workspaceIds,
      issuedAt: now.toISOString(),
      expiresAt: input.expiresAt,
    });
    recordTokenLifecycleAuditInTx(tx, 'auth.token.issue', record, actor, now);
    return { kind: 'issue', record };
  }

  if (input.kind === 'revoke') {
    const record = revokeOpenKitAccessTokenRecordInTx(tx, input.tokenId, now);
    if (record) {
      recordTokenLifecycleAuditInTx(tx, 'auth.token.revoke', record, actor, now);
    }
    return { kind: 'revoke', record };
  }

  const rotated = rotateOpenKitAccessTokenRecordInTx(tx, input.tokenId, {
    graceSeconds: input.graceSeconds,
    successor: input.successor,
    now,
  });
  if (rotated) {
    recordTokenLifecycleAuditInTx(tx, 'auth.token.rotate', rotated.record, actor, now);
  }
  return { kind: 'rotate', value: rotated };
}

/** Wraps an open CoreDb SQLite handle as a `StorageWriteTx` for direct test/bridge callers. */
export function createCoreDbWriteTxAdapter(coreDb: CoreDb): StorageWriteTx {
  return {
    get: <T>(sqlText: string, ...params: unknown[]) =>
      coreDb.sqlite.prepare(sqlText).get(...params) as T | undefined,
    all: <T>(sqlText: string, ...params: unknown[]) =>
      coreDb.sqlite.prepare(sqlText).all(...params) as T[],
    run: (sqlText: string, ...params: unknown[]) => {
      const result = coreDb.sqlite.prepare(sqlText).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
  };
}
