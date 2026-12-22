import { allocateEntityId, readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { CoreDb } from '../storage/db.js';
import {
  type ControlAccessTokenIssuerRef,
  ControlAccessTokenIssuerRefSchema,
  type ControlAccessTokenPrincipalRef,
  ControlAccessTokenPrincipalRefSchema,
  type ControlAccessTokenRunSubject,
  ControlAccessTokenRunSubjectSchema,
  type ControlAccessTokenVerification,
  createOpenKitAccessTokenSecret,
  evaluateOpenKitAccessTokenUsability,
  hashOpenKitAccessTokenSecret,
  normalizeOpenKitAccessTokenScope,
  type OpenKitAccessTokenScope,
  type OpenKitAccessTokenStatus,
} from './access-token.js';
import { isCanonicalUserActive } from './canonical-user-records.js';
import type { Actor } from './identity.js';

/** Stable server_settings key prefix for one user's default server-admin token id. */
const DEFAULT_SERVER_ADMIN_TOKEN_SETTING_KEY_PREFIX = 'auth.default_server_admin_token.';

/** Fixed v1 default-pointer payload; unusable or malformed supported payloads retain null fallback. */
const DefaultServerAdminTokenV1Schema = z.object({ tokenId: z.string().min(1) }).strip();

/** Input for creating one durable OpenKit access-token record. */
export interface CreateOpenKitAccessTokenRecordInput {
  /** User id that owns the token. */
  ownerUserId: string;
  /** Actual issuance principal when the owning producer has proved it; never inferred from owner. */
  issuerRef?: ControlAccessTokenIssuerRef | null;
  /** Existing-record native client selection, never a public caller field. */
  principalRef?: ControlAccessTokenPrincipalRef | null;
  /** Token scope. */
  scope: OpenKitAccessTokenScope;
  /** Workspace ids bound to workspace-scoped tokens. */
  workspaceIds: readonly string[];
  /** Expiration timestamp. */
  expiresAt: string;
  /** Current time. */
  now?: Date;
  /** Optional deterministic token id for tests. */
  tokenId?: string;
  /** Optional deterministic token secret for tests. */
  secret?: string;
  /** Previous token id when this token replaces an older token. */
  predecessorTokenId?: string | null;
}

/** Newly issued OpenKit access token. */
export interface OpenKitAccessTokenIssueResult {
  /** Durable token id. */
  tokenId: string;
  /** Plaintext token secret returned exactly once by the caller. */
  secret: string;
  /** Redacted durable record created for the token. */
  record: OpenKitAccessTokenRecord;
}

/** Input for rotating one durable OpenKit access-token record. */
export interface RotateOpenKitAccessTokenRecordInput {
  /** Grace window in seconds for the predecessor token. */
  graceSeconds: number;
  /** Current time. */
  now?: Date;
}

/** Hash-only successor material prepared outside the native deciding section. */
export interface PreparedOpenKitAccessTokenRotationInput
  extends RotateOpenKitAccessTokenRecordInput {
  readonly successor: {
    readonly tokenId: string;
    readonly tokenHash: string;
  };
}

/** Original mutation-time snapshots, without a plaintext credential. */
export type PreparedOpenKitAccessTokenRotationResult = Omit<
  OpenKitAccessTokenRotationResult,
  'secret'
>;

/** Newly issued token plus the rotated predecessor record. */
export interface OpenKitAccessTokenRotationResult extends OpenKitAccessTokenIssueResult {
  /** Redacted predecessor record after rotation. */
  rotatedRecord: OpenKitAccessTokenRecord;
}

/** Private redacted durable OpenKit access-token record; public projections omit issuerRef. */
export interface OpenKitAccessTokenRecord {
  /** Durable token id. */
  tokenId: string;
  /** User id that owns the token. */
  ownerUserId: string;
  /** Actual issuance principal, or no verified lineage for a legacy/unsupported link. */
  issuerRef: ControlAccessTokenIssuerRef | null;
  /** Actual native Integration selection; only NULL means an ordinary User token. */
  principalRef: ControlAccessTokenPrincipalRef | null;
  /** Native run subject, never a useful Human or Integration credential. */
  runSubject: ControlAccessTokenRunSubject | null;
  /** Token scope. */
  scope: OpenKitAccessTokenScope;
  /** Workspace ids bound to workspace-scoped tokens. */
  workspaceIds: string[];
  /** Token lifecycle status. */
  status: OpenKitAccessTokenStatus;
  /** Issue timestamp. */
  issuedAt: string;
  /** Expiration timestamp. */
  expiresAt: string;
  /** Revocation timestamp. */
  revokedAt: string | null;
  /** Previous token id for rotated tokens. */
  predecessorTokenId: string | null;
  /** Rotation grace expiry. */
  rotatedGraceExpiresAt: string | null;
  /** Last successful use timestamp. */
  lastUsedAt: string | null;
  /** Last successful use channel. */
  lastUsedChannel: string | null;
  /** Last successful use source summary. */
  lastUsedSource: string | null;
}

/** Verified durable OpenKit access-token record. */
export type VerifiedOpenKitAccessTokenRecord = OpenKitAccessTokenRecord;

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

/** Exact existing hash-only insertion tuple, shared by issuance and native stopped recovery. */
export interface InsertOpenKitAccessTokenRecordInput {
  readonly tokenId: string;
  readonly tokenHash: string;
  readonly ownerUserId: string;
  readonly scope: OpenKitAccessTokenScope;
  readonly workspaceIds: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly predecessorTokenId?: string | null;
  readonly issuerRef?: ControlAccessTokenIssuerRef | null;
  readonly principalRef?: ControlAccessTokenPrincipalRef | null;
  readonly runSubject?: ControlAccessTokenRunSubject;
}

/** Current non-secret deployment-administrator authority proved from durable Token state. */
export interface CurrentDeploymentAdminAuthority {
  /** Token id that currently grants server administration, absent only in local mode. */
  readonly tokenId: string | null;
  /** Canonical user that owns the authority. */
  readonly userId: string;
}

/** Raised when an operation has no current usable deployment-administrator authority. */
export class DeploymentAdminRequiredError extends Error {
  public constructor() {
    super('Current deployment administrator authority is required.');
    this.name = 'DeploymentAdminRequiredError';
  }
}

export { accessTokenActor } from './audit-attribution.js';

/** Reports whether a caller-supplied access-token expiry is strictly after the server clock. */
export function isAccessTokenExpiryStrictlyFuture(expiresAt: string, now: Date): boolean {
  const expiresMs = Date.parse(expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > now.getTime();
}

/** Creates one durable OpenKit access-token record in the server Core database. */
export function createOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  input: CreateOpenKitAccessTokenRecordInput
): OpenKitAccessTokenIssueResult {
  const binding = normalizeOpenKitAccessTokenScope(input.scope, input.workspaceIds);
  const tokenId = input.tokenId ?? allocateEntityId('tok');
  const secret = input.secret ?? createOpenKitAccessTokenSecret();
  const now = (input.now ?? new Date()).toISOString();
  const record = insertOpenKitAccessTokenRecord(coreDb, {
    ...input,
    scope: binding.scope,
    workspaceIds: binding.workspaceIds,
    tokenId,
    tokenHash: hashOpenKitAccessTokenSecret(secret),
    issuedAt: now,
  });
  return { record, secret, tokenId };
}

/** Inserts and reads back one record without generating or transporting its plaintext material. */
export function insertOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  input: InsertOpenKitAccessTokenRecordInput
): OpenKitAccessTokenRecord {
  const runSubject = input.runSubject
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
  coreDb.sqlite
    .prepare(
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
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`
    )
    .run(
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
  const record = getOpenKitAccessTokenRecord(coreDb, input.tokenId);
  if (!record) {
    throw new Error(`OpenKit access token record was not created: ${input.tokenId}`);
  }
  return record;
}

/** Revalidates the current hash proof and authority, then records use on CoreDb. */
export function recordVerifiedOpenKitAccessTokenUse(
  coreDb: CoreDb,
  input: ControlAccessTokenVerification
): VerifiedOpenKitAccessTokenRecord | null {
  const row = coreDb.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens WHERE token_id = ?'
    )
    .get(input.tokenId) as OpenKitAccessTokenRow | undefined;
  if (!row || row.token_hash !== input.expectedHash) return null;
  return readRetainedV1(row, () => {
    const now = input.now ? new Date(input.now) : new Date();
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
        {
          run: (sqlText, ...params) => {
            const res = coreDb.sqlite.prepare(sqlText).run(...params);
            return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
          },
        },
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
    if (!isCanonicalUserActive(coreDb, row.owner_user_id)) return null;
    const record = readOpenKitAccessTokenRecord(row);
    if (record.runSubject) {
      revokeOpenKitAccessTokenRecord(coreDb, record.tokenId, now);
      return null;
    }
    if (!readCurrentOpenKitAccessTokenLineage(coreDb, record, now)) return null;
    coreDb.sqlite
      .prepare(
        `UPDATE openkit_access_tokens
         SET last_used_at = ?, last_used_channel = ?, last_used_source = ? WHERE token_id = ?`
      )
      .run(now.toISOString(), input.channel ?? null, input.source ?? null, row.token_id);
    return getOpenKitAccessTokenRecord(coreDb, row.token_id);
  });
}

/** Lists durable OpenKit access-token records without token hashes or plaintext secrets. */
export function listOpenKitAccessTokenRecords(coreDb: CoreDb): OpenKitAccessTokenRecord[] {
  const rows = coreDb.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens ORDER BY issued_at DESC, token_id DESC'
    )
    .all() as OpenKitAccessTokenRow[];
  return rows.map(readOpenKitAccessTokenRecord);
}

/** Revokes one OpenKit access-token rotation family immediately. */
export function revokeOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  tokenId: string,
  now = new Date()
): OpenKitAccessTokenRecord | null {
  const row = coreDb.sqlite
    .prepare('SELECT schema_version AS schemaVersion FROM openkit_access_tokens WHERE token_id = ?')
    .get(tokenId);
  if (!row) return null;

  return readRetainedV1(row, () => {
    const family = `WITH RECURSIVE rotation_family(token_id) AS (
      SELECT token_id FROM openkit_access_tokens WHERE token_id = ?
      UNION
      SELECT adjacent.token_id FROM rotation_family AS family
      JOIN openkit_access_tokens AS current ON current.token_id = family.token_id
      JOIN openkit_access_tokens AS adjacent
        ON adjacent.predecessor_token_id = current.token_id
        OR adjacent.token_id = current.predecessor_token_id
    )`;
    const rows = coreDb.sqlite
      .prepare(
        `${family}
      SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens
      WHERE token_id IN (SELECT token_id FROM rotation_family)`
      )
      .all(tokenId) as OpenKitAccessTokenRow[];
    const records = rows.map(readOpenKitAccessTokenRecord);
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
    coreDb.sqlite
      .prepare(
        `${family}
      UPDATE openkit_access_tokens
      SET status = 'revoked', revoked_at = ?
      WHERE token_id IN (SELECT token_id FROM rotation_family) AND status != 'revoked'`
      )
      .run(tokenId, now.toISOString());
    return getOpenKitAccessTokenRecord(coreDb, tokenId);
  });
}

/** Rotates one active OpenKit access token. */
export function rotateOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  tokenId: string,
  input: PreparedOpenKitAccessTokenRotationInput
): PreparedOpenKitAccessTokenRotationResult | null;
export function rotateOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  tokenId: string,
  input: RotateOpenKitAccessTokenRecordInput
): OpenKitAccessTokenRotationResult | null;
export function rotateOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  tokenId: string,
  input: RotateOpenKitAccessTokenRecordInput | PreparedOpenKitAccessTokenRotationInput
): OpenKitAccessTokenRotationResult | PreparedOpenKitAccessTokenRotationResult | null {
  const predecessor = getOpenKitAccessTokenRecord(coreDb, tokenId);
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
  const rotate = coreDb.sqlite.transaction(() => {
    coreDb.sqlite
      .prepare(
        `UPDATE openkit_access_tokens
         SET status = 'rotated', rotated_grace_expires_at = ?
         WHERE token_id = ?`
      )
      .run(graceExpiresAt, tokenId);

    const issued =
      'successor' in input
        ? {
            tokenId: input.successor.tokenId,
            record: insertOpenKitAccessTokenRecord(coreDb, {
              ...input.successor,
              issuedAt: now.toISOString(),
              expiresAt: current.expiresAt,
              ownerUserId: current.ownerUserId,
              predecessorTokenId: current.tokenId,
              issuerRef: current.issuerRef,
              principalRef: current.principalRef,
              scope: current.scope,
              workspaceIds: current.workspaceIds,
            }),
          }
        : createOpenKitAccessTokenRecord(coreDb, {
            expiresAt: current.expiresAt,
            now,
            ownerUserId: current.ownerUserId,
            predecessorTokenId: current.tokenId,
            issuerRef: current.issuerRef,
            principalRef: current.principalRef,
            scope: current.scope,
            workspaceIds: current.workspaceIds,
          });
    const rotatedRecord = getOpenKitAccessTokenRecord(coreDb, tokenId);

    if (!rotatedRecord) {
      throw new Error(`OpenKit access token record was not rotated: ${tokenId}`);
    }

    return { ...issued, rotatedRecord };
  });

  return rotate();
}

/** Reads one redacted OpenKit access-token record. */
export function getOpenKitAccessTokenRecord(
  coreDb: CoreDb,
  tokenId: string
): OpenKitAccessTokenRecord | null {
  const row = coreDb.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens WHERE token_id = ?'
    )
    .get(tokenId) as OpenKitAccessTokenRow | undefined;
  return row ? readOpenKitAccessTokenRecord(row) : null;
}

/** Current native lifecycle facts, not Kernel grants. NULL lineage never invents a human issuer. */
export function readCurrentOpenKitAccessTokenLineage(
  coreDb: CoreDb,
  token: OpenKitAccessTokenRecord,
  now = new Date()
): { issuers: OpenKitAccessTokenRecord[]; terminalUserId: string | null } | null {
  if (token.runSubject || (token.scope === 'user' && !token.principalRef)) return null;
  if (token.principalRef?.delegation) {
    if (token.scope !== 'server-admin' || token.principalRef.id !== token.tokenId) return null;
  } else if (token.principalRef) {
    const root = getOpenKitAccessTokenRecord(coreDb, token.principalRef.id);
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
      !isCanonicalUserActive(coreDb, current.ownerUserId) ||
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
      return isCanonicalUserActive(coreDb, issuer.id)
        ? { issuers, terminalUserId: issuer.id }
        : null;
    }
    const next = getOpenKitAccessTokenRecord(coreDb, issuer.id);
    if (!next) return null;
    issuers.push(next);
    current = next;
  }
  return null;
}

function defaultServerAdminTokenSettingKey(ownerUserId: string): string {
  return `${DEFAULT_SERVER_ADMIN_TOKEN_SETTING_KEY_PREFIX}${ownerUserId}`;
}

/** Resolves the non-secret server-admin token id granting session derived admin authority. */
export function resolveSessionDeploymentAdminTokenId(
  coreDb: CoreDb,
  ownerUserId: string,
  now = new Date()
): string | null {
  if (!isCanonicalUserActive(coreDb, ownerUserId)) {
    return null;
  }

  const usable = listOwnedUsableServerAdminTokens(coreDb, ownerUserId, now);
  if (usable.length === 0) {
    return null;
  }

  const stored = readDefaultServerAdminTokenId(coreDb, ownerUserId);
  if (stored && usable.some((token) => token.tokenId === stored)) {
    return stored;
  }

  return usable[0]?.tokenId ?? null;
}

/** Persists one owned usable server-admin token as the user's explicit default. */
export function setDefaultServerAdminTokenId(
  coreDb: CoreDb,
  ownerUserId: string,
  tokenId: string,
  now = new Date()
): boolean {
  const token = getOpenKitAccessTokenRecord(coreDb, tokenId);
  if (
    !token ||
    token.ownerUserId !== ownerUserId ||
    token.scope !== 'server-admin' ||
    !evaluateOpenKitAccessTokenUsability(token, now).usable ||
    !readCurrentOpenKitAccessTokenLineage(coreDb, token, now)
  ) {
    return false;
  }

  readDefaultServerAdminTokenId(coreDb, ownerUserId);
  coreDb.sqlite
    .prepare(
      `INSERT INTO server_settings (key, value, updated_at, schema_version)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, schema_version = excluded.schema_version`
    )
    .run(
      defaultServerAdminTokenSettingKey(ownerUserId),
      JSON.stringify({ tokenId }),
      now.toISOString(),
      writeRetainedV1({}).schemaVersion
    );
  return true;
}

/** Lists the signed-in user's redacted server-admin tokens plus the effective default token id. */
export function listOwnedServerAdminAccessTokens(
  coreDb: CoreDb,
  ownerUserId: string,
  now = new Date()
): { defaultTokenId: string | null; items: OpenKitAccessTokenRecord[] } {
  return {
    defaultTokenId: resolveSessionDeploymentAdminTokenId(coreDb, ownerUserId, now),
    items: listOwnedServerAdminTokenRecords(coreDb, ownerUserId),
  };
}

function listOwnedUsableServerAdminTokens(
  coreDb: CoreDb,
  ownerUserId: string,
  now: Date
): OpenKitAccessTokenRecord[] {
  return listOwnedServerAdminTokenRecords(coreDb, ownerUserId).filter(
    (token) =>
      evaluateOpenKitAccessTokenUsability(token, now).usable &&
      readCurrentOpenKitAccessTokenLineage(coreDb, token, now) !== null
  );
}

/** Lists server-admin tokens owned by one user, newest first. */
export function listOwnedServerAdminTokenRecords(
  coreDb: CoreDb,
  ownerUserId: string
): OpenKitAccessTokenRecord[] {
  const rows = coreDb.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, * FROM openkit_access_tokens
       WHERE owner_user_id = ? AND scope = 'server-admin'
       ORDER BY issued_at DESC, token_id DESC`
    )
    .all(ownerUserId) as OpenKitAccessTokenRow[];
  return rows.map(readOpenKitAccessTokenRecord);
}

/** Reads the stored per-user default server-admin token id when present. */
export function readDefaultServerAdminTokenId(coreDb: CoreDb, ownerUserId: string): string | null {
  const row = coreDb.sqlite
    .prepare('SELECT schema_version AS schemaVersion, value FROM server_settings WHERE key = ?')
    .get(defaultServerAdminTokenSettingKey(ownerUserId)) as
    | { schemaVersion: unknown; value: string }
    | undefined;
  if (!row) {
    return null;
  }

  return readRetainedV1(row, () => {
    try {
      const parsed = DefaultServerAdminTokenV1Schema.safeParse(JSON.parse(row.value));
      return parsed.success ? parsed.data.tokenId : null;
    } catch {
      return null;
    }
  });
}

function readOpenKitAccessTokenRecord(row: OpenKitAccessTokenRow): OpenKitAccessTokenRecord {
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

/** Rechecks current deployment-administrator authority from durable user and Token owners. */
export function requireCurrentDeploymentAdmin(
  coreDb: CoreDb,
  actor: Actor | undefined,
  now = new Date()
): CurrentDeploymentAdminAuthority {
  if (!actor || !isCanonicalUserActive(coreDb, actor.userId)) {
    throw new DeploymentAdminRequiredError();
  }
  if (actor.kind === 'local') {
    return { tokenId: null, userId: actor.userId };
  }
  if (actor.kind === 'session') {
    const tokenId = actor.adminTokenId
      ? resolveSessionDeploymentAdminTokenId(coreDb, actor.userId, now)
      : null;
    if (tokenId) {
      return { tokenId, userId: actor.userId };
    }
    throw new DeploymentAdminRequiredError();
  }
  const token = actor.tokenId ? getOpenKitAccessTokenRecord(coreDb, actor.tokenId) : undefined;
  if (
    token?.ownerUserId === actor.userId &&
    token.scope === 'server-admin' &&
    actor.tokenScope === 'server-admin' &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readCurrentOpenKitAccessTokenLineage(coreDb, token, now) !== null
  ) {
    return { tokenId: token.tokenId, userId: actor.userId };
  }
  throw new DeploymentAdminRequiredError();
}

/** Revokes the disabled user's usable Tokens inside the original Core lifecycle transaction. */
export function revokeUserAccessTokensInDb(
  coreDb: CoreDb,
  userId: string,
  disabledAt: string
): void {
  coreDb.sqlite
    .prepare(
      `UPDATE openkit_access_tokens
       SET status = 'revoked', revoked_at = ?
       WHERE owner_user_id = ? AND status IN ('active', 'rotated')`
    )
    .run(disabledAt, userId);
}
