import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  AccessTokenIdSchema,
  AuthenticationSessionIdSchema,
  DeploymentIdSchema,
  type PolicyDocumentV1,
  readRetainedV1,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  type ApiOperationId,
  OPERATION_METADATA,
  type OperationMetadata,
} from '@openkit/protocol/operations';
import { OpenKitAccessTokenScopeSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  type AuthorityFactReader,
  evaluateWithClientAuthority,
  isCredentialUsable,
  isDeploymentAdministrator,
  permitsEntry,
  readAccessTokenActor,
  readClientAuthorityInputs,
  readProductAuthInput,
  readTokenLineage,
  resolveSessionAdminToken,
} from '../policy/authority-evaluator.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import { restoreRecord, storedRecord } from '../workspace/data-root-restore-record.js';
import {
  AccessTokenScopeError,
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
  DeploymentAdminRequiredError,
  type InsertOpenKitAccessTokenRecordInput,
  type OpenKitAccessTokenRecord,
  type PreparedOpenKitAccessTokenRotationInput,
  type PreparedOpenKitAccessTokenRotationResult,
  type VerifiedOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from './audit-attribution.js';
import { isCanonicalUserActiveInTx } from './canonical-user-records.js';
import type { Actor } from './identity.js';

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

export interface OpenKitAccessTokenRow {
  schemaVersion: unknown;
  token_id: string;
  token_hash: string;
  owner_user_id: string;
  issuer_ref_json: string | null;
  principal_ref_json: string | null;
  run_subject_json: string | null;
  scope: OpenKitAccessTokenScope;
  status: OpenKitAccessTokenStatus;
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
  predecessor_token_id: string | null;
  rotated_grace_expires_at: string | null;
  last_used_at: string | null;
  last_used_entry: string | null;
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

const TOKEN_WORKSPACES_QUERY_CHUNK_SIZE = 500;

function listTokenWorkspaceIdsInTx(tx: StorageReadTx, tokenId: string): string[] {
  return tx
    .all<{ readonly workspace_id: string }>(
      `SELECT workspace_id
       FROM token_workspaces
       WHERE token_id = ?
       ORDER BY workspace_id ASC`,
      tokenId
    )
    .map((row) => row.workspace_id);
}

function loadTokenWorkspaceIdsMapInTx(
  tx: StorageReadTx,
  tokenIds: readonly string[]
): Map<string, string[]> {
  const byToken = new Map<string, string[]>();
  for (let start = 0; start < tokenIds.length; start += TOKEN_WORKSPACES_QUERY_CHUNK_SIZE) {
    const chunk = tokenIds.slice(start, start + TOKEN_WORKSPACES_QUERY_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = tx.all<{ readonly token_id: string; readonly workspace_id: string }>(
      `SELECT token_id, workspace_id
       FROM token_workspaces
       WHERE token_id IN (${placeholders})
       ORDER BY token_id ASC, workspace_id ASC`,
      ...chunk
    );
    for (const row of rows) {
      const existing = byToken.get(row.token_id);
      if (existing) existing.push(row.workspace_id);
      else byToken.set(row.token_id, [row.workspace_id]);
    }
  }
  return byToken;
}

function loadAllTokenWorkspaceIdsMapInTx(tx: StorageReadTx): Map<string, string[]> {
  const byToken = new Map<string, string[]>();
  const rows = tx.all<{ readonly token_id: string; readonly workspace_id: string }>(
    `SELECT token_id, workspace_id
     FROM token_workspaces
     ORDER BY token_id ASC, workspace_id ASC`
  );
  for (const row of rows) {
    const existing = byToken.get(row.token_id);
    if (existing) existing.push(row.workspace_id);
    else byToken.set(row.token_id, [row.workspace_id]);
  }
  return byToken;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

const channelWorkspaceIds = z.array(WorkspaceIdSchema);
const channelTime = z.iso.datetime();

/** A-IDN-32: only the owner can establish a fresh, non-administrative Channel principal. */
function checkChannelPrincipal(
  record: InsertOpenKitAccessTokenRecordInput | OpenKitAccessTokenRecord,
  fields = storedRecord
) {
  if (!record.principalRef?.channel) return;
  const scope = fields.parse(OpenKitAccessTokenScopeSchema, record.scope);
  try {
    normalizeOpenKitAccessTokenScope(scope, record.workspaceIds);
  } catch (cause) {
    if (!(cause instanceof AccessTokenScopeError)) throw cause;
    fields.invalid(cause);
  }
  fields.parse(channelTime, record.issuedAt);
  fields.parse(channelTime, record.expiresAt);
  if ('status' in record) {
    if (record.status === 'revoked') fields.parse(channelTime, record.revokedAt);
    else if (
      (record.status !== 'active' && record.status !== 'expired') ||
      record.revokedAt !== null
    )
      fields.invalid(new Error('Inconsistent Channel Token lifecycle.'));
    if (record.rotatedGraceExpiresAt !== null)
      fields.invalid(new Error('Unexpected Channel Token rotation.'));
  }
  if (
    record.principalRef.id !== record.tokenId ||
    record.issuerRef?.kind !== 'user' ||
    record.issuerRef.id !== record.ownerUserId ||
    record.scope === 'server-admin' ||
    ('runSubject' in record && record.runSubject) ||
    record.predecessorTokenId != null
  )
    fields.invalid(new Error('Invalid Channel Token principal.'));
}

export function readOpenKitAccessTokenRowInTx(
  tx: StorageReadTx,
  row: OpenKitAccessTokenRow
): OpenKitAccessTokenRecord {
  return decodeAccessTokenRow(row, listTokenWorkspaceIdsInTx(tx, row.token_id), storedRecord);
}

export function readOpenKitAccessTokenRowsInTx(
  tx: StorageReadTx,
  rows: readonly OpenKitAccessTokenRow[]
): OpenKitAccessTokenRecord[] {
  if (rows.length === 0) return [];
  const workspaceIdsByToken = loadTokenWorkspaceIdsMapInTx(
    tx,
    rows.map((row) => row.token_id)
  );
  return rows.map((row) =>
    decodeAccessTokenRow(row, workspaceIdsByToken.get(row.token_id) ?? [], storedRecord)
  );
}

function decodeAccessTokenRow(
  row: OpenKitAccessTokenRow,
  rawWorkspaceIds: readonly string[],
  fields: typeof storedRecord
): OpenKitAccessTokenRecord {
  const record = readRetainedV1(row, () => {
    const scope = fields.parse(OpenKitAccessTokenScopeSchema, row.scope);
    const seen = new Set<string>();
    for (const workspaceId of rawWorkspaceIds) {
      if (
        typeof workspaceId !== 'string' ||
        workspaceId.length === 0 ||
        workspaceId.trim() !== workspaceId ||
        seen.has(workspaceId)
      ) {
        fields.invalid(new Error('Invalid stored access-token workspace binding.'));
      }
      seen.add(workspaceId);
    }
    let workspaceIds: string[];
    try {
      workspaceIds = normalizeOpenKitAccessTokenScope(scope, rawWorkspaceIds).workspaceIds;
    } catch (cause) {
      if (!(cause instanceof AccessTokenScopeError)) throw cause;
      fields.invalid(cause);
    }
    const principalRef =
      row.principal_ref_json === null
        ? null
        : fields.parse(ControlAccessTokenPrincipalRefSchema, fields.json(row.principal_ref_json));
    if (principalRef?.channel) {
      fields.parse(channelWorkspaceIds, workspaceIds);
    }
    return {
      expiresAt: row.expires_at,
      issuedAt: row.issued_at,
      lastUsedAt: row.last_used_at,
      lastUsedEntry: row.last_used_entry,
      lastUsedSource: row.last_used_source,
      ownerUserId: row.owner_user_id,
      issuerRef: parseIssuerRef(row.issuer_ref_json),
      runSubject:
        row.run_subject_json == null
          ? null
          : fields.parse(ControlAccessTokenRunSubjectSchema, fields.json(row.run_subject_json)),
      principalRef,
      predecessorTokenId: row.predecessor_token_id,
      revokedAt: row.revoked_at,
      rotatedGraceExpiresAt: row.rotated_grace_expires_at,
      scope,
      status: row.status,
      tokenId: row.token_id,
      workspaceIds,
    };
  });
  checkChannelPrincipal(record, fields);
  return record;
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
  return row ? readOpenKitAccessTokenRowInTx(tx, row) : null;
}

/** Lists all redacted OpenKit access-token records inside an off-Main storage transaction. */
export function listOpenKitAccessTokenRecordsInTx(tx: StorageReadTx): OpenKitAccessTokenRecord[] {
  const rows = tx.all<OpenKitAccessTokenRow>(
    'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens ORDER BY issued_at DESC, token_id DESC'
  );
  if (rows.length === 0) return [];
  const workspaceIdsByToken = loadAllTokenWorkspaceIdsMapInTx(tx);
  return rows.map((row) =>
    decodeAccessTokenRow(row, workspaceIdsByToken.get(row.token_id) ?? [], storedRecord)
  );
}

/** Lists potentially usable non-run access tokens in SQL so posture scans skip historical run tokens. */
export function listActiveNonRunOpenKitAccessTokenRecordsInTx(
  tx: StorageReadTx
): OpenKitAccessTokenRecord[] {
  const rows = tx.all<OpenKitAccessTokenRow>(
    `SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens
     WHERE run_subject_json IS NULL
       AND (status = 'active' OR (status = 'rotated' AND rotated_grace_expires_at IS NOT NULL))
       AND revoked_at IS NULL
     ORDER BY issued_at DESC, token_id DESC`
  );
  return readOpenKitAccessTokenRowsInTx(tx, rows);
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
  return readOpenKitAccessTokenRowsInTx(tx, rows);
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

/** Storage-transaction adapter for `AuthorityFactReader`; reads strictly inside `tx`. */
function txAuthorityReader(tx: StorageReadTx): AuthorityFactReader {
  const readToken = (tokenId: string) => getOpenKitAccessTokenRecordInTx(tx, tokenId);
  return {
    isUserActive: (userId) => isCanonicalUserActiveInTx(tx, userId),
    readUserKind: (userId) =>
      tx.get<{ kind: string }>('SELECT kind FROM users WHERE id = ?', userId)?.kind ?? null,
    readOwnedServerAdminTokens: (userId) => {
      if (!isCanonicalUserActiveInTx(tx, userId))
        return { active: false, tokens: [], defaultTokenId: () => null };
      return {
        active: true,
        tokens: listOwnedServerAdminTokenRecordsInTx(tx, userId),
        defaultTokenId: () => readDefaultServerAdminTokenIdInTx(tx, userId),
      };
    },
    readToken,
    readLineageToken: readToken,
    readSession: (sessionId) =>
      tx.get<{ userId: string; expiresAt: number }>(
        'SELECT user_id AS userId, expires_at AS expiresAt FROM session WHERE id = ?',
        sessionId
      ),
  };
}

/** Resolves the non-secret server-admin token id granting session derived admin authority in tx. */
export function resolveSessionDeploymentAdminTokenIdInTx(
  tx: StorageReadTx,
  ownerUserId: string,
  now = new Date()
): string | null {
  return resolveSessionAdminToken(txAuthorityReader(tx), ownerUserId, now);
}

/** Checks current deployment-administrator authority inside an off-Main storage transaction. */
export function isCurrentDeploymentAdministratorInTx(
  tx: StorageReadTx,
  actor: Actor,
  now = new Date()
): boolean {
  return isDeploymentAdministrator(txAuthorityReader(tx), actor, now);
}

/** Rechecks presented session or bearer Token usability inside an off-Main storage transaction. */
export function isCredentialUsableInTx(tx: StorageReadTx, actor: Actor, now = new Date()): boolean {
  return isCredentialUsable(txAuthorityReader(tx), actor, now);
}

/** Resolves current access-token actor attribution inside an off-Main storage transaction. */
export function currentAccessTokenActorInTx(tx: StorageReadTx, actor: Actor) {
  return readAccessTokenActor(txAuthorityReader(tx), actor);
}

/** Inserts and reads back one hash-only access-token record inside an off-Main write transaction. */
export function insertOpenKitAccessTokenRecordInTx(
  tx: StorageWriteTx,
  input: InsertOpenKitAccessTokenRecordInput
): OpenKitAccessTokenRecord {
  const binding = normalizeOpenKitAccessTokenScope(input.scope, input.workspaceIds);
  const issuerRef =
    input.issuerRef == null ? null : ControlAccessTokenIssuerRefSchema.parse(input.issuerRef);
  const principalRef =
    input.principalRef == null
      ? null
      : ControlAccessTokenPrincipalRefSchema.parse(input.principalRef);
  if (principalRef?.channel) {
    channelWorkspaceIds.parse(input.workspaceIds);
    checkChannelPrincipal(input);
  }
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
        status,
        issued_at,
        expires_at,
        predecessor_token_id,
        issuer_ref_json,
        principal_ref_json, run_subject_json
      ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL)`,
    input.tokenId,
    input.tokenHash,
    input.ownerUserId,
    binding.scope,
    writeRetainedV1({}).schemaVersion,
    input.issuedAt,
    input.expiresAt,
    input.predecessorTokenId ?? null,
    issuerRef === null ? null : JSON.stringify(issuerRef),
    principalRef === null ? null : JSON.stringify(principalRef)
  );
  for (const workspaceId of [...binding.workspaceIds].sort()) {
    tx.run(
      'INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)',
      input.tokenId,
      workspaceId
    );
  }
  const record = getOpenKitAccessTokenRecordInTx(tx, input.tokenId);
  if (!record) {
    throw new Error(`OpenKit access token record was not created: ${input.tokenId}`);
  }
  return record;
}

/** Ends one active Token by its ID alone, so that a damaged row ends too. */
export function endAccessTokenRowInTx(tx: StorageWriteTx, tokenId: string, now: Date): void {
  tx.run(
    `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ?
     WHERE token_id = ? AND status = 'active'`,
    now.toISOString(),
    tokenId
  );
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
    const records = readOpenKitAccessTokenRowsInTx(tx, rows);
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
  if (predecessor?.principalRef?.channel) return null;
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
  const reader = txAuthorityReader(tx);
  const token = getOpenKitAccessTokenRecordInTx(tx, tokenId);
  if (
    !token ||
    token.ownerUserId !== ownerUserId ||
    token.scope !== 'server-admin' ||
    !evaluateOpenKitAccessTokenUsability(token, now).usable ||
    !readTokenLineage(reader, token, now)
  ) {
    return false;
  }
  const previousEffectiveTokenId = resolveSessionAdminToken(reader, ownerUserId, now);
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
  // Record an explicit Audit transition ONLY when the effective session admin token actually
  // changes so unchanged same-token selection preserves continuity while A -> B -> A is detected.
  if (previousEffectiveTokenId !== null && previousEffectiveTokenId !== tokenId) {
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId: null,
        action: 'auth.token.default-admin-change',
        category: 'system',
        actor: { kind: 'system', id: 'openkit-identity', responsibleUserId: ownerUserId },
        subject: { kind: 'user', id: ownerUserId },
        outcome: 'succeeded',
        resource: `user:${ownerUserId}`,
        severity: 'info',
        now,
        occurredAt: now,
        summary: 'Default server-admin token changed.',
      })
    );
  }
  return true;
}

/** Closed administrator authority occurrences persisted on Workspace work-policy grants (9004/9005). */
export type AdminGrantAuthorityOccurrence =
  | {
      readonly kind: 'administrator-access-token';
      readonly credentialId: string;
    }
  | {
      readonly kind: 'administrator-auth-session';
      readonly authSessionId: string;
      readonly credentialId: string;
    }
  | {
      readonly kind: 'local-deployment-administrator';
      readonly deploymentId: string;
    };

function hasAuditAtOrAfterInTx(
  coreTx: StorageReadTx,
  action: string,
  sinceMs: number,
  resource?: string
): boolean {
  const rows =
    resource !== undefined
      ? coreTx.all<{ readonly occurredAt: string }>(
          `SELECT occurred_at AS occurredAt FROM audit_events WHERE action = ? AND resource = ?`,
          action,
          resource
        )
      : coreTx.all<{ readonly occurredAt: string }>(
          `SELECT occurred_at AS occurredAt FROM audit_events WHERE action = ?`,
          action
        );
  for (const row of rows) {
    const occurredMs = Date.parse(row.occurredAt);
    if (!Number.isFinite(occurredMs) || occurredMs >= sinceMs) {
      return true;
    }
  }
  return false;
}

/** Returns true when Core Audit shows `user.disable` for `userId` at or after `since`. */
export function hasInterveningUserDisableInTx(
  coreTx: StorageReadTx,
  userId: string,
  since: string
): boolean {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return true;
  return hasAuditAtOrAfterInTx(coreTx, 'user.disable', sinceMs, `user:${userId}`);
}

/** Returns true when Core Audit shows a `server`-mode startup at or after `since`. */
export function hasInterveningServerModeBootInTx(coreTx: StorageReadTx, since: string): boolean {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return true;
  return hasAuditAtOrAfterInTx(coreTx, 'deployment.mode.server-started', sinceMs);
}

/**
 * Resolves the exact current deployment-administrator occurrence for `actor` inside an ordered
 * Core read transaction, or `null` when `actor` is not acting under a valid administrator
 * occurrence (SUP-ADMIN-GRANT-OCCURRENCE-1228 / 9004, 9005).
 */
export function resolveGoalAdminAuthorityOccurrenceInTx(
  coreTx: StorageReadTx,
  input: {
    readonly actor: Actor;
    readonly deploymentId: string | null;
    readonly coreMode: 'local' | 'server' | undefined;
    readonly now?: Date | undefined;
  }
): AdminGrantAuthorityOccurrence | null {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) return null;
  const reader = txAuthorityReader(coreTx);
  const { actor } = input;
  if (!reader.isUserActive(actor.userId)) return null;

  if (actor.kind === 'local') {
    if (input.coreMode !== 'local') return null;
    if (!input.deploymentId || !DeploymentIdSchema.safeParse(input.deploymentId).success) {
      return null;
    }
    const localRows = coreTx.all<{ readonly id: string }>(
      `SELECT id FROM users WHERE kind = 'local' AND status = 'active'`
    );
    if (localRows.length !== 1 || localRows[0]?.id !== actor.userId) return null;
    return {
      kind: 'local-deployment-administrator',
      deploymentId: input.deploymentId,
    };
  }

  if (actor.kind === 'token') {
    if (
      actor.tokenScope !== 'server-admin' ||
      !actor.tokenId ||
      !AccessTokenIdSchema.safeParse(actor.tokenId).success
    ) {
      return null;
    }
    if (!isDeploymentAdministrator(reader, actor, now)) return null;
    return {
      kind: 'administrator-access-token',
      credentialId: actor.tokenId,
    };
  }

  if (
    !actor.sessionId ||
    !AuthenticationSessionIdSchema.safeParse(actor.sessionId).success ||
    !actor.adminTokenId ||
    !AccessTokenIdSchema.safeParse(actor.adminTokenId).success
  ) {
    return null;
  }
  if (!isCredentialUsable(reader, actor, now)) return null;
  const selectedTokenId = resolveSessionAdminToken(reader, actor.userId, now);
  if (selectedTokenId !== actor.adminTokenId) return null;
  return {
    kind: 'administrator-auth-session',
    authSessionId: actor.sessionId,
    credentialId: actor.adminTokenId,
  };
}

/**
 * Verifies uninterrupted continuity of one persisted administrator authority occurrence inside an
 * ordered Core read transaction (SUP-ADMIN-GRANT-OCCURRENCE-1228 / 9004, 9005).
 */
export function verifyGoalAdminAuthorityOccurrenceInTx(
  coreTx: StorageReadTx,
  input: {
    readonly responsibleUserId: string;
    readonly occurrence: AdminGrantAuthorityOccurrence;
    readonly since: string;
    readonly deploymentId: string | null;
    readonly coreMode: 'local' | 'server' | undefined;
    readonly now?: Date | undefined;
  }
): boolean {
  const now = input.now ?? new Date();
  const sinceMs = Date.parse(input.since);
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(sinceMs)) return false;
  const reader = txAuthorityReader(coreTx);
  if (!reader.isUserActive(input.responsibleUserId)) return false;
  if (hasInterveningUserDisableInTx(coreTx, input.responsibleUserId, input.since)) return false;

  const { occurrence } = input;
  if (occurrence.kind === 'local-deployment-administrator') {
    if (input.coreMode !== 'local') return false;
    if (
      !input.deploymentId ||
      !DeploymentIdSchema.safeParse(occurrence.deploymentId).success ||
      input.deploymentId !== occurrence.deploymentId
    ) {
      return false;
    }
    const localRows = coreTx.all<{ readonly id: string }>(
      `SELECT id FROM users WHERE kind = 'local' AND status = 'active'`
    );
    if (localRows.length !== 1 || localRows[0]?.id !== input.responsibleUserId) return false;
    if (hasInterveningServerModeBootInTx(coreTx, input.since)) return false;
    return true;
  }

  if (occurrence.kind === 'administrator-access-token') {
    if (!AccessTokenIdSchema.safeParse(occurrence.credentialId).success) return false;
    const token = reader.readToken(occurrence.credentialId);
    return (
      token !== null &&
      token.ownerUserId === input.responsibleUserId &&
      token.scope === 'server-admin' &&
      evaluateOpenKitAccessTokenUsability(token, now).usable &&
      readTokenLineage(reader, token, now) !== null
    );
  }

  if (
    !AuthenticationSessionIdSchema.safeParse(occurrence.authSessionId).success ||
    !AccessTokenIdSchema.safeParse(occurrence.credentialId).success
  ) {
    return false;
  }
  const session = reader.readSession(occurrence.authSessionId);
  if (
    !session ||
    session.userId !== input.responsibleUserId ||
    session.expiresAt <= now.getTime()
  ) {
    return false;
  }
  const token = reader.readToken(occurrence.credentialId);
  if (
    !token ||
    token.ownerUserId !== input.responsibleUserId ||
    token.scope !== 'server-admin' ||
    !evaluateOpenKitAccessTokenUsability(token, now).usable ||
    readTokenLineage(reader, token, now) === null
  ) {
    return false;
  }
  if (resolveSessionAdminToken(reader, input.responsibleUserId, now) !== occurrence.credentialId) {
    return false;
  }
  // Explicit A -> B -> A default switch leaves a durable system Audit; unchanged A -> A does not.
  if (
    hasAuditAtOrAfterInTx(
      coreTx,
      'auth.token.default-admin-change',
      sinceMs,
      `user:${input.responsibleUserId}`
    )
  ) {
    return false;
  }
  // Implicit fallback A -> B -> A: without an explicit default pinned to this token, any newer
  // owned server-admin token that was usable at/after `since` preempted newest-first selection.
  const explicitDefault = readDefaultServerAdminTokenIdInTx(coreTx, input.responsibleUserId);
  if (explicitDefault === null) {
    const owned = listOwnedServerAdminTokenRecordsInTx(coreTx, input.responsibleUserId);
    for (const other of owned) {
      if (other.tokenId === token.tokenId) continue;
      const newerThanGrantToken =
        other.issuedAt > token.issuedAt ||
        (other.issuedAt === token.issuedAt && other.tokenId > token.tokenId);
      if (!newerThanGrantToken) continue;
      const otherRevokedMs = other.revokedAt
        ? Date.parse(other.revokedAt)
        : Number.POSITIVE_INFINITY;
      const otherExpiresMs = other.expiresAt
        ? Date.parse(other.expiresAt)
        : Number.POSITIVE_INFINITY;
      if (otherRevokedMs >= sinceMs && otherExpiresMs > sinceMs) {
        return false;
      }
    }
  }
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
    const record = readOpenKitAccessTokenRowInTx(tx, row);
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
    // A-IDN-13: only the Channel port authenticates this principal, never the bearer route.
    if (record.principalRef?.channel || !isCanonicalUserActiveInTx(tx, row.owner_user_id))
      return null;
    if (record.runSubject) {
      revokeOpenKitAccessTokenRecordInTx(tx, record.tokenId, now);
      return null;
    }
    if (!readTokenLineage(txAuthorityReader(tx), record, now)) return null;
    tx.run(
      `UPDATE openkit_access_tokens
       SET last_used_at = ?, last_used_entry = ?, last_used_source = ?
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
      (target.status === 'active' && Boolean(readTokenLineage(txAuthorityReader(tx), target, now))))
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
  return permitsEntry({
    operationId: operation,
    policyOperation: metadata.policyOperation,
    input,
    actor,
    modelRole: null,
    principal: actor.tokenId ?? actor.userId,
    administrator: isCurrentDeploymentAdministratorInTx(tx, actor),
    delegated:
      source?.principalRef?.delegation === 'operations' && source.ownerUserId === actor.userId,
    ...(ceremony ? { ceremony } : {}),
  });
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
  now = new Date(),
  serverPolicy?: PolicyDocumentV1 | undefined
): PolicyDecision {
  const reader = txAuthorityReader(tx);
  const input = readProductAuthInput(reader, actor, target, operation, mutating, now);
  const client = readClientAuthorityInputs(reader, actor, target, operation, mutating, now);
  const decision = evaluateWithClientAuthority(
    input,
    client,
    serverPolicy ? { serverPolicy: { document: serverPolicy, now: now.getTime() } } : undefined
  );
  if (target.kind === 'server' && decision.effect !== 'allow' && !input.facts.administrator)
    throw new DeploymentAdminRequiredError();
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

/** Records who issued, ended or rotated a Token, in the transaction that does it. */
export function recordTokenLifecycleAuditInTx(
  tx: StorageWriteTx,
  ...[action, record, actor, now]:
    | [
        action: 'auth.token.issue' | 'auth.token.rotate',
        record: OpenKitAccessTokenRecord,
        actor: Actor,
        now: Date,
      ]
    | [
        action: 'auth.token.revoke',
        record: Pick<OpenKitAccessTokenRecord, 'tokenId'>,
        actor: Actor,
        now: Date,
      ]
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
  const auditActor =
    actor.kind === 'token'
      ? { kind: 'integration' as const, id: actor.tokenId!, responsibleUserId: actor.userId }
      : { kind: 'user' as const, id: actor.userId };
  const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: auditActor });
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: null,
      action,
      category: 'system',
      actor: auditActor,
      ...(delegatedBy === undefined ? {} : { delegatedBy }),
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
    readonly serverPolicy?: PolicyDocumentV1 | undefined;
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

  const isSelfRevoke =
    input.kind === 'revoke' &&
    getOpenKitAccessTokenRecordInTx(tx, input.tokenId)?.ownerUserId === input.actor.userId;
  // Only the browser exchange supplies this fact. Manual token.create still targets the server.
  const selfIssue = input.kind === 'issue' && input.selfMcpOAuth;
  if (
    selfIssue &&
    (actor.kind === 'token' ||
      input.ownerUserId !== actor.userId ||
      !input.forMcpClient ||
      (input.scope !== 'workspace' && input.scope !== 'workspace-readonly') ||
      input.workspaceIds.length === 0 ||
      Date.parse(input.expiresAt) <= now.getTime())
  )
    return { kind: 'denied', code: 'core.auth.scope_forbidden' };
  const target =
    isSelfRevoke || selfIssue ? ({ kind: 'user' } as const) : ({ kind: 'server' } as const);
  const appliedServerPolicy = isSelfRevoke ? undefined : options.serverPolicy;

  try {
    if (
      evaluateCoreAuthorizationInTx(tx, actor, target, 'api.call', true, now, appliedServerPolicy)
        .effect !== 'allow' ||
      (target.kind === 'server' &&
        appliedServerPolicy !== undefined &&
        evaluateCoreAuthorizationInTx(
          tx,
          actor,
          { kind: 'user' },
          'api.call',
          true,
          now,
          appliedServerPolicy
        ).effect !== 'allow')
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
    const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: auditActor });
    appendAuditEvent(
      tx,
      prepareAuditEvent({
        workspaceId: null,
        action: input.enabled ? 'auth.token.delegation.grant' : 'auth.token.delegation.revoke',
        category: 'system',
        actor: auditActor,
        ...(delegatedBy === undefined ? {} : { delegatedBy }),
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

/** Read-only snapshot of OpenKit access tokens and admin default settings for restore reconciliation. */
export interface RestoreAccessTokenSnapshot {
  readonly tokens: readonly OpenKitAccessTokenRow[];
  readonly workspaceIdsByTokenId: ReadonlyMap<string, readonly string[]>;
  readonly usableTokenIds: ReadonlySet<string>;
  readonly defaultAdminSettings: readonly {
    readonly key: string;
    readonly value: string;
    readonly updated_at: string;
    readonly schema_version: number;
  }[];
}

/** Result counts from reconciling OpenKit access tokens during whole-deployment restore. */
export interface ReconcileAccessTokensOnRestoreResult {
  readonly endedAccessTokens: number;
  readonly narrowedAccessTokens: number;
}

/** Returns true when a stored `principal_ref_json` identifies a Channel Token (`A-STO-123`). */
function isChannelPrincipalRefJson(principalRefJson: string | null): boolean {
  if (!principalRefJson) return false;
  try {
    const parsed = JSON.parse(principalRefJson) as unknown;
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      'channel' in parsed &&
      parsed.channel !== null &&
      parsed.channel !== undefined
    );
  } catch {
    return false;
  }
}

/** Records one system Audit event for a Channel Token revoked during whole-deployment restore. */
function appendRestoredChannelTokenRevokeAuditInTx(
  tx: StorageWriteTx,
  tokenId: string,
  now: Date
): void {
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: null,
      action: 'auth.token.revoke',
      category: 'system',
      actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null },
      outcome: 'succeeded',
      resource: `auth-token:${tokenId}`,
      severity: 'info',
      now,
      summary: `Access token ${tokenId} revoked on whole-deployment restore (Channel state excluded).`,
    })
  );
}

/** Reads all OpenKit access tokens and computes which ones are currently in force inside `tx`. */
export function readAccessTokenSnapshotForRestoreInTx(
  tx: StorageReadTx,
  now: Date,
  source: 'replaced' | 'staged'
): RestoreAccessTokenSnapshot {
  const tokens = tx.all<OpenKitAccessTokenRow>(
    'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens ORDER BY token_id'
  );
  const workspaceIdsByTokenId = loadAllTokenWorkspaceIdsMapInTx(tx);
  const knownTokenIds = new Set(tokens.map((row) => row.token_id));
  for (const tokenId of workspaceIdsByTokenId.keys()) {
    if (!knownTokenIds.has(tokenId)) {
      const fields = source === 'replaced' ? restoreRecord('access Token', 1) : storedRecord;
      fields.invalid(new Error(`Orphan token_workspaces binding for missing Token ${tokenId}.`));
    }
  }
  const reader = txAuthorityReader(tx);
  const usableTokenIds = new Set<string>();
  for (const row of tokens) {
    const record = decodeAccessTokenRow(
      row,
      workspaceIdsByTokenId.get(row.token_id) ?? [],
      source === 'replaced' ? restoreRecord('access Token', row.schemaVersion) : storedRecord
    );
    // Channel state is excluded at whole-deployment restore (A-STO-123), so Channel Tokens never stay active.
    if (
      !record.runSubject &&
      !record.principalRef?.channel &&
      evaluateOpenKitAccessTokenUsability(record, now).usable &&
      readTokenLineage(reader, record, now) !== null
    ) {
      usableTokenIds.add(record.tokenId);
    }
  }
  const defaultAdminSettings = tx.all<{
    readonly key: string;
    readonly value: string;
    readonly updated_at: string;
    readonly schema_version: number;
  }>(
    `SELECT key, value, updated_at, schema_version
     FROM server_settings
     WHERE key LIKE ?`,
    `${DEFAULT_SERVER_ADMIN_TOKEN_SETTING_KEY_PREFIX}%`
  );
  return { tokens, workspaceIdsByTokenId, usableTokenIds, defaultAdminSettings };
}

/**
 * Reconciles OpenKit access tokens in a staged Core restore database against the replaced Core
 * snapshot. Tokens stay in force only when usable on both sides, taking the present record so
 * narrowing (scope, Workspaces, delegation, expiry) stays in force. When `replaced` is null, all
 * tokens are revoked per A-FLT-74.
 */
export function reconcileAccessTokensOnRestoreInTx(
  stagedTx: StorageWriteTx,
  replaced: RestoreAccessTokenSnapshot | null,
  now: Date
): ReconcileAccessTokensOnRestoreResult {
  const nowIso = now.toISOString();
  if (!replaced) {
    const channelTokenIds = stagedTx
      .all<{ readonly token_id: string; readonly principal_ref_json: string | null }>(
        `SELECT token_id, principal_ref_json
         FROM openkit_access_tokens
         WHERE status <> 'revoked'
         ORDER BY token_id`
      )
      .filter((row) => isChannelPrincipalRefJson(row.principal_ref_json))
      .map((row) => row.token_id);
    const endedAccessTokens = stagedTx.run(
      `UPDATE openkit_access_tokens
       SET status = 'revoked', revoked_at = ?
       WHERE status <> 'revoked'`,
      nowIso
    ).changes;
    for (const tokenId of channelTokenIds) {
      appendRestoredChannelTokenRevokeAuditInTx(stagedTx, tokenId, now);
    }
    stagedTx.run(
      'DELETE FROM server_settings WHERE key LIKE ?',
      `${DEFAULT_SERVER_ADMIN_TOKEN_SETTING_KEY_PREFIX}%`
    );
    return { endedAccessTokens, narrowedAccessTokens: 0 };
  }

  const stagedSnapshot = readAccessTokenSnapshotForRestoreInTx(stagedTx, now, 'staged');
  const replacedById = new Map(replaced.tokens.map((row) => [row.token_id, row]));
  let endedAccessTokens = 0;
  let narrowedAccessTokens = 0;

  for (const stagedRow of stagedSnapshot.tokens) {
    const presentRow = replacedById.get(stagedRow.token_id);
    const inForceOnBoth =
      stagedSnapshot.usableTokenIds.has(stagedRow.token_id) &&
      presentRow !== undefined &&
      replaced.usableTokenIds.has(presentRow.token_id) &&
      presentRow.token_hash === stagedRow.token_hash &&
      presentRow.owner_user_id === stagedRow.owner_user_id;

    if (inForceOnBoth) {
      const presentWorkspaceIds = replaced.workspaceIdsByTokenId.get(presentRow.token_id) ?? [];
      const stagedWorkspaceIds = stagedSnapshot.workspaceIdsByTokenId.get(stagedRow.token_id) ?? [];
      const narrowed =
        presentRow.scope !== stagedRow.scope ||
        !sameStringArray(presentWorkspaceIds, stagedWorkspaceIds) ||
        presentRow.principal_ref_json !== stagedRow.principal_ref_json ||
        presentRow.expires_at !== stagedRow.expires_at ||
        presentRow.status !== stagedRow.status ||
        presentRow.rotated_grace_expires_at !== stagedRow.rotated_grace_expires_at;
      stagedTx.run(
        `UPDATE openkit_access_tokens
         SET scope = ?,
             status = ?,
             expires_at = ?,
             revoked_at = ?,
             rotated_grace_expires_at = ?,
             issuer_ref_json = ?,
             principal_ref_json = ?,
             run_subject_json = ?,
             last_used_at = ?,
             last_used_entry = ?,
             last_used_source = ?
         WHERE token_id = ?`,
        presentRow.scope,
        presentRow.status,
        presentRow.expires_at,
        presentRow.revoked_at,
        presentRow.rotated_grace_expires_at,
        presentRow.issuer_ref_json,
        presentRow.principal_ref_json,
        presentRow.run_subject_json,
        presentRow.last_used_at,
        presentRow.last_used_entry,
        presentRow.last_used_source,
        stagedRow.token_id
      );
      stagedTx.run('DELETE FROM token_workspaces WHERE token_id = ?', stagedRow.token_id);
      for (const workspaceId of presentWorkspaceIds) {
        stagedTx.run(
          'INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)',
          stagedRow.token_id,
          workspaceId
        );
      }
      if (narrowed) narrowedAccessTokens += 1;
    } else if (stagedRow.status !== 'revoked') {
      stagedTx.run(
        `UPDATE openkit_access_tokens
         SET status = 'revoked', revoked_at = ?
         WHERE token_id = ?`,
        presentRow?.revoked_at ?? nowIso,
        stagedRow.token_id
      );
      if (isChannelPrincipalRefJson(stagedRow.principal_ref_json)) {
        appendRestoredChannelTokenRevokeAuditInTx(stagedTx, stagedRow.token_id, now);
      }
      endedAccessTokens += 1;
    }
  }

  // Fixed-point lineage pass: revoke any surviving token whose issuer lineage broke after updates.
  for (;;) {
    const remaining = readOpenKitAccessTokenRowsInTx(
      stagedTx,
      stagedTx.all<OpenKitAccessTokenRow>(
        `SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens
         WHERE status <> 'revoked'`
      )
    );
    const reader = txAuthorityReader(stagedTx);
    let newlyRevoked = 0;
    for (const record of remaining) {
      if (
        record.runSubject ||
        record.principalRef?.channel ||
        !evaluateOpenKitAccessTokenUsability(record, now).usable ||
        readTokenLineage(reader, record, now) === null
      ) {
        stagedTx.run(
          `UPDATE openkit_access_tokens
           SET status = 'revoked', revoked_at = ?
           WHERE token_id = ?`,
          nowIso,
          record.tokenId
        );
        if (record.principalRef?.channel) {
          appendRestoredChannelTokenRevokeAuditInTx(stagedTx, record.tokenId, now);
        }
        endedAccessTokens += 1;
        newlyRevoked += 1;
      }
    }
    if (newlyRevoked === 0) break;
  }

  const finalSnapshot = readAccessTokenSnapshotForRestoreInTx(stagedTx, now, 'staged');
  for (const setting of replaced.defaultAdminSettings) {
    try {
      const parsed = DefaultServerAdminTokenV1Schema.safeParse(JSON.parse(setting.value));
      if (parsed.success && finalSnapshot.usableTokenIds.has(parsed.data.tokenId)) {
        stagedTx.run(
          `INSERT INTO server_settings (key, value, updated_at, schema_version)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             updated_at = excluded.updated_at,
             schema_version = excluded.schema_version`,
          setting.key,
          setting.value,
          setting.updated_at,
          setting.schema_version
        );
      }
    } catch {
      // Ignore malformed default setting in replaced Core.
    }
  }
  for (const setting of finalSnapshot.defaultAdminSettings) {
    try {
      const parsed = DefaultServerAdminTokenV1Schema.safeParse(JSON.parse(setting.value));
      if (!parsed.success || !finalSnapshot.usableTokenIds.has(parsed.data.tokenId)) {
        stagedTx.run('DELETE FROM server_settings WHERE key = ?', setting.key);
      }
    } catch {
      stagedTx.run('DELETE FROM server_settings WHERE key = ?', setting.key);
    }
  }

  return { endedAccessTokens, narrowedAccessTokens };
}
