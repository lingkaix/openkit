import { allocateEntityId } from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import { auditAuthenticationFromActor } from './audit-attribution.js';
import type {
  BetterAuthRefusalCode,
  ControlBetterAuthActor,
  ControlBetterAuthInput,
  ControlBetterAuthResult,
} from './better-auth-codecs.js';
import { isServerBootstrapCompleteInTx } from './bootstrap-ensure-native.js';
import { isCanonicalUserActiveInTx } from './canonical-user-records.js';
import {
  currentAccessTokenActorInTx,
  evaluateCoreAuthorizationInTx,
  isCurrentDeploymentAdministratorInTx,
  permitsNativeEntryInTx,
  presentControlFacts,
} from './identity-tx.js';

// ============================================================================
// Raw SQLite row <-> JS record projections for Better Auth's 4 owned tables
// ============================================================================

interface RawUserRow {
  id: string;
  display_name: string;
  email: string;
  email_verified: number;
  image: string | null;
  created_at: number;
  updated_at: number;
  kind: 'local' | 'human';
  last_seen_at: string | null;
  status: 'active' | 'disabled';
  disabled_at: string | null;
  personal_workspace_id: string | null;
}

interface RawSessionRow {
  id: string;
  user_id: string;
  token: string;
  expires_at: number;
  created_at: number;
  updated_at: number;
  ip_address: string | null;
  user_agent: string | null;
}

interface RawAccountRow {
  id: string;
  account_id: string;
  provider_id: string;
  user_id: string;
  password: string | null;
  access_token: string | null;
  refresh_token: string | null;
  id_token: string | null;
  access_token_expires_at: number | null;
  refresh_token_expires_at: number | null;
  scope: string | null;
  created_at: number;
  updated_at: number;
}

interface RawVerificationRow {
  id: string;
  identifier: string;
  value: string;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

function projectUser(row: RawUserRow) {
  return {
    id: row.id,
    displayName: row.display_name,
    email: row.email,
    emailVerified: Boolean(row.email_verified),
    image: row.image,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    kind: row.kind,
    lastSeenAt: row.last_seen_at,
    status: row.status,
    disabledAt: row.disabled_at,
    personalWorkspaceId: row.personal_workspace_id,
  };
}

function projectSession(row: RawSessionRow) {
  return {
    id: row.id,
    userId: row.user_id,
    token: row.token,
    expiresAt: new Date(row.expires_at),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
  };
}

function projectAccount(row: RawAccountRow) {
  return {
    id: row.id,
    accountId: row.account_id,
    providerId: row.provider_id,
    userId: row.user_id,
    password: row.password,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    idToken: row.id_token,
    accessTokenExpiresAt:
      row.access_token_expires_at === null ? null : new Date(row.access_token_expires_at),
    refreshTokenExpiresAt:
      row.refresh_token_expires_at === null ? null : new Date(row.refresh_token_expires_at),
    scope: row.scope,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function projectVerification(row: RawVerificationRow) {
  return {
    id: row.id,
    identifier: row.identifier,
    value: row.value,
    expiresAt: new Date(row.expires_at),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

type ColumnKind = 'text' | 'boolean' | 'date';
interface ColumnMeta {
  readonly sql: string;
  readonly kind: ColumnKind;
}

const BETTER_AUTH_TABLES = {
  users: {
    table: 'users',
    columns: {
      id: { sql: 'id', kind: 'text' },
      displayName: { sql: 'display_name', kind: 'text' },
      name: { sql: 'display_name', kind: 'text' },
      email: { sql: 'email', kind: 'text' },
      emailVerified: { sql: 'email_verified', kind: 'boolean' },
      image: { sql: 'image', kind: 'text' },
      createdAt: { sql: 'created_at', kind: 'date' },
      updatedAt: { sql: 'updated_at', kind: 'date' },
      kind: { sql: 'kind', kind: 'text' },
      lastSeenAt: { sql: 'last_seen_at', kind: 'text' },
      status: { sql: 'status', kind: 'text' },
      disabledAt: { sql: 'disabled_at', kind: 'text' },
      personalWorkspaceId: { sql: 'personal_workspace_id', kind: 'text' },
    } as Record<string, ColumnMeta>,
    project: (row: unknown) => projectUser(row as RawUserRow),
  },
  session: {
    table: 'session',
    columns: {
      id: { sql: 'id', kind: 'text' },
      userId: { sql: 'user_id', kind: 'text' },
      token: { sql: 'token', kind: 'text' },
      expiresAt: { sql: 'expires_at', kind: 'date' },
      createdAt: { sql: 'created_at', kind: 'date' },
      updatedAt: { sql: 'updated_at', kind: 'date' },
      ipAddress: { sql: 'ip_address', kind: 'text' },
      userAgent: { sql: 'user_agent', kind: 'text' },
    } as Record<string, ColumnMeta>,
    project: (row: unknown) => projectSession(row as RawSessionRow),
  },
  account: {
    table: 'account',
    columns: {
      id: { sql: 'id', kind: 'text' },
      accountId: { sql: 'account_id', kind: 'text' },
      providerId: { sql: 'provider_id', kind: 'text' },
      userId: { sql: 'user_id', kind: 'text' },
      password: { sql: 'password', kind: 'text' },
      accessToken: { sql: 'access_token', kind: 'text' },
      refreshToken: { sql: 'refresh_token', kind: 'text' },
      idToken: { sql: 'id_token', kind: 'text' },
      accessTokenExpiresAt: { sql: 'access_token_expires_at', kind: 'date' },
      refreshTokenExpiresAt: { sql: 'refresh_token_expires_at', kind: 'date' },
      scope: { sql: 'scope', kind: 'text' },
      createdAt: { sql: 'created_at', kind: 'date' },
      updatedAt: { sql: 'updated_at', kind: 'date' },
    } as Record<string, ColumnMeta>,
    project: (row: unknown) => projectAccount(row as RawAccountRow),
  },
  verification: {
    table: 'verification',
    columns: {
      id: { sql: 'id', kind: 'text' },
      identifier: { sql: 'identifier', kind: 'text' },
      value: { sql: 'value', kind: 'text' },
      expiresAt: { sql: 'expires_at', kind: 'date' },
      createdAt: { sql: 'created_at', kind: 'date' },
      updatedAt: { sql: 'updated_at', kind: 'date' },
    } as Record<string, ColumnMeta>,
    project: (row: unknown) => projectVerification(row as RawVerificationRow),
  },
} as const;

type BetterAuthTableName = keyof typeof BETTER_AUTH_TABLES;

const BetterAuthWhereItemSchema = z
  .object({
    field: z.string().min(1),
    value: z.union([
      z.string(),
      z.number(),
      z.boolean(),
      z.date(),
      z.null(),
      z.array(z.union([z.string(), z.number(), z.boolean(), z.date()])),
    ]),
    operator: z
      .enum([
        'eq',
        'ne',
        'lt',
        'lte',
        'gt',
        'gte',
        'in',
        'not_in',
        'contains',
        'starts_with',
        'ends_with',
      ])
      .optional(),
    connector: z.enum(['AND', 'OR']).optional(),
    mode: z.enum(['sensitive', 'insensitive']).optional(),
  })
  .strict();

/** Closed query envelope for off-Main Better Auth SDK reads (`findOne`, `findMany`, `count`). */
export const BetterAuthReadQuerySchema = z
  .object({
    action: z.enum(['findOne', 'findMany', 'count']),
    model: z.enum(['user', 'users', 'session', 'account', 'verification']),
    where: z.array(BetterAuthWhereItemSchema).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    offset: z.number().int().min(0).optional(),
    sortBy: z
      .object({
        field: z.string().min(1),
        direction: z.enum(['asc', 'desc']),
      })
      .strict()
      .optional(),
  })
  .strict();

export type BetterAuthReadQuery = z.infer<typeof BetterAuthReadQuerySchema>;

function normalizeTableName(model: BetterAuthReadQuery['model']): BetterAuthTableName {
  return model === 'user' ? 'users' : model;
}

function toSqlValue(value: unknown, kind: ColumnKind): unknown {
  if (value === null || value === undefined) return null;
  if (kind === 'date') {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : value;
    }
  }
  if (kind === 'boolean') {
    return value ? 1 : 0;
  }
  return value;
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function buildWhereClause(
  tableMeta: (typeof BETTER_AUTH_TABLES)[BetterAuthTableName],
  where: BetterAuthReadQuery['where']
): { readonly clause: string; readonly params: unknown[] } {
  if (!where || where.length === 0) return { clause: '', params: [] };
  const parts: string[] = [];
  const params: unknown[] = [];

  for (let index = 0; index < where.length; index++) {
    const item = where[index]!;
    const col = Object.hasOwn(tableMeta.columns, item.field)
      ? tableMeta.columns[item.field]
      : undefined;
    if (!col) {
      throw new Error(`Unsupported Better Auth field: ${item.field}`);
    }
    const op = item.operator ?? 'eq';
    const insensitive = item.mode === 'insensitive' && col.kind === 'text';
    const lhs = insensitive ? `lower(${col.sql})` : col.sql;
    let condition: string;

    if (op === 'in' || op === 'not_in') {
      const values = Array.isArray(item.value) ? item.value : [item.value];
      if (values.length === 0) {
        condition = op === 'in' ? '0 = 1' : '1 = 1';
      } else {
        const placeholders = values.map(() => '?').join(', ');
        for (const v of values) {
          const converted = toSqlValue(v, col.kind);
          params.push(
            insensitive && typeof converted === 'string' ? converted.toLowerCase() : converted
          );
        }
        condition = `${lhs} ${op === 'in' ? 'IN' : 'NOT IN'} (${placeholders})`;
      }
    } else if (op === 'contains' || op === 'starts_with' || op === 'ends_with') {
      const raw = String(item.value ?? '');
      const normalized = insensitive ? raw.toLowerCase() : raw;
      const escaped = escapeLike(normalized);
      const pattern =
        op === 'contains' ? `%${escaped}%` : op === 'starts_with' ? `${escaped}%` : `%${escaped}`;
      params.push(pattern);
      condition = `${lhs} LIKE ? ESCAPE '\\'`;
    } else if (item.value === null) {
      condition = op === 'ne' ? `${col.sql} IS NOT NULL` : `${col.sql} IS NULL`;
    } else {
      const sqlOp =
        op === 'eq'
          ? '='
          : op === 'ne'
            ? '!='
            : op === 'lt'
              ? '<'
              : op === 'lte'
                ? '<='
                : op === 'gt'
                  ? '>'
                  : '>=';
      const converted = toSqlValue(item.value, col.kind);
      params.push(
        insensitive && typeof converted === 'string' ? converted.toLowerCase() : converted
      );
      condition = `${lhs} ${sqlOp} ?`;
    }

    if (index === 0) {
      parts.push(condition);
    } else {
      const connector = item.connector ?? 'AND';
      parts.push(`${connector} ${condition}`);
    }
  }

  return { clause: ` WHERE ${parts.join(' ')}`, params };
}

/** Executes one allowlisted Better Auth read (`findOne`, `findMany`, `count`) inside a read tx. */
export function readBetterAuthInTx(
  tx: StorageReadTx,
  query: BetterAuthReadQuery
):
  | { readonly kind: 'one'; readonly record: Record<string, unknown> | null }
  | { readonly kind: 'many'; readonly records: Record<string, unknown>[] }
  | { readonly kind: 'count'; readonly count: number } {
  const tableName = normalizeTableName(query.model);
  const meta = BETTER_AUTH_TABLES[tableName];
  const { clause, params } = buildWhereClause(meta, query.where);

  if (query.action === 'count') {
    const row = tx.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${meta.table}${clause}`,
      ...params
    );
    return { kind: 'count', count: row?.count ?? 0 };
  }

  let orderClause = '';
  if (query.sortBy) {
    const sortCol = Object.hasOwn(meta.columns, query.sortBy.field)
      ? meta.columns[query.sortBy.field]
      : undefined;
    if (!sortCol) {
      throw new Error(`Unsupported Better Auth sort field: ${query.sortBy.field}`);
    }
    orderClause = ` ORDER BY ${sortCol.sql} ${query.sortBy.direction === 'desc' ? 'DESC' : 'ASC'}`;
  }

  if (query.action === 'findOne') {
    const row = tx.get<unknown>(
      `SELECT * FROM ${meta.table}${clause}${orderClause} LIMIT 1`,
      ...params
    );
    return { kind: 'one', record: row ? meta.project(row) : null };
  }

  const limitClause = query.limit !== undefined ? ` LIMIT ${query.limit}` : '';
  const offsetClause =
    query.offset !== undefined
      ? query.limit !== undefined
        ? ` OFFSET ${query.offset}`
        : ` LIMIT -1 OFFSET ${query.offset}`
      : '';
  const rows = tx.all<unknown>(
    `SELECT * FROM ${meta.table}${clause}${orderClause}${limitClause}${offsetClause}`,
    ...params
  );
  return { kind: 'many', records: rows.map((row) => meta.project(row)) };
}

// ============================================================================
// Pure StorageWriteTx execution for all 18 configured Better Auth mutations
// ============================================================================

export type BetterAuthTxOutcome =
  | { readonly ok: true; readonly result: ControlBetterAuthResult }
  | { readonly ok: false; readonly refusal: BetterAuthRefusalCode };

function readCurrentSessionInTx(tx: StorageReadTx, actor: ControlBetterAuthActor, nowMs: number) {
  const row = tx.get<RawSessionRow>('SELECT * FROM session WHERE token = ?', actor.sessionToken);
  if (!row || row.user_id !== actor.userId || row.expires_at < nowMs) return null;
  return projectSession(row);
}

function alreadyRegisteredInTx(tx: StorageReadTx, email: string): boolean {
  return (
    tx.get<{ id: string }>('SELECT id FROM users WHERE lower(trim(email)) = ?', email) !== undefined
  );
}

/** The record that a Better Auth write names, by the field with which it selects that record. */
export function betterAuthRequestedKey(input: ControlBetterAuthInput): string | null {
  switch (input.kind) {
    case 'human-create':
    case 'credential-account-create':
    case 'session-create':
      return input.record.id;
    case 'session-refresh':
      return input.token;
    case 'profile-update':
    case 'user-address-replace':
      return input.userId;
    case 'account-password-update':
      return input.accountId;
    case 'verification-consume':
      return input.verificationId;
    case 'user-mark-verified':
      return input.email;
    default:
      // The other writes report only how many rows changed.
      return null;
  }
}

/** The same field, read from the record that the write reports. */
export function betterAuthResultKey(
  result: ControlBetterAuthResult,
  input: ControlBetterAuthInput
): string | null {
  if (result.kind === 'mutation' || !result.record) return null;
  if (input.kind === 'session-refresh') {
    return result.kind === 'session' ? result.record.token : null;
  }
  if (input.kind === 'user-mark-verified') {
    return result.kind === 'user' ? result.record.email : null;
  }
  return result.record.id;
}

/**
 * Applies one configured Better Auth mutation inside an off-Main Core write transaction.
 *
 * All validation and refusal checks execute strictly BEFORE any SQL mutation, so returning
 * `{ ok: false, refusal }` guarantees zero writes were performed in the transaction.
 */
export function applyControlBetterAuthInTx(
  tx: StorageWriteTx,
  input: ControlBetterAuthInput,
  now = new Date()
): BetterAuthTxOutcome {
  const nowMs = now.getTime();

  if (input.kind === 'registration-invite' || input.kind === 'registration-complete') {
    if (!isServerBootstrapCompleteInTx(tx)) {
      return { ok: false, refusal: 'bootstrap_incomplete' };
    }
    const identifier = `registration:${input.digest}`;

    if (input.kind === 'registration-invite') {
      const actor = presentControlFacts(input.requestActor);
      let authorized = false;
      try {
        authorized =
          permitsNativeEntryInTx(tx, actor, 'user.registration-invite') &&
          isCurrentDeploymentAdministratorInTx(tx, actor, now) &&
          evaluateCoreAuthorizationInTx(tx, actor, { kind: 'server' }, 'api.call', true, now)
            .effect === 'allow';
      } catch {
        authorized = false;
      }
      if (!authorized) {
        return { ok: false, refusal: 'registration_forbidden' };
      }
      if (input.expiresAt.getTime() <= nowMs) {
        return { ok: false, refusal: 'registration_expiry_invalid' };
      }
      const email = input.email.toLowerCase();
      if (alreadyRegisteredInTx(tx, email)) {
        return { ok: false, refusal: 'registration_unavailable' };
      }
      const auditActor =
        actor.kind === 'token'
          ? currentAccessTokenActorInTx(tx, actor)
          : { kind: 'user' as const, id: actor.userId };
      const auditAuth = auditAuthenticationFromActor(actor);

      tx.run(
        "DELETE FROM verification WHERE identifier LIKE 'registration:%' AND value = ?",
        email
      );
      const invitationId = allocateEntityId('verif');
      const runResult = tx.run(
        `INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        invitationId,
        identifier,
        email,
        input.expiresAt.getTime(),
        nowMs,
        nowMs
      );
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          workspaceId: null,
          action: 'user.registration-invite',
          category: 'system',
          actor: auditActor,
          authentication: auditAuth,
          outcome: 'succeeded',
          resource: `registration-invitation:${invitationId}`,
          severity: 'info',
          now,
          summary: 'Registration invitation issued.',
        })
      );
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }

    // Check invitation validity BEFORE deleting so a refused attempt never consumes the row.
    const existingInvite = tx.get<RawVerificationRow>(
      'SELECT * FROM verification WHERE identifier = ?',
      identifier
    );
    if (
      !existingInvite ||
      existingInvite.expires_at <= nowMs ||
      alreadyRegisteredInTx(tx, existingInvite.value)
    ) {
      return { ok: false, refusal: 'registration_invalid' };
    }
    const deleted = tx.run('DELETE FROM verification WHERE id = ?', existingInvite.id);
    if (deleted.changes !== 1) {
      return { ok: false, refusal: 'registration_invalid' };
    }
    const userId = allocateEntityId('usr');
    tx.run(
      `INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at, status, disabled_at)
       VALUES (?, ?, ?, 0, NULL, ?, ?, 'human', NULL, 'active', NULL)`,
      userId,
      input.name,
      existingInvite.value,
      nowMs,
      nowMs
    );
    const runResult = tx.run(
      `INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
       VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
      allocateEntityId('acct'),
      userId,
      userId,
      input.passwordHash,
      nowMs,
      nowMs
    );
    return {
      ok: true,
      result: {
        kind: 'mutation',
        changes: runResult.changes,
        lastInsertRowid: runResult.lastInsertRowid,
      },
    };
  }

  if (input.kind === 'session-owned-delete') {
    const requestActor = presentControlFacts(input.requestActor);
    let allowed = false;
    try {
      allowed =
        evaluateCoreAuthorizationInTx(tx, requestActor, { kind: 'user' }, 'api.call', true, now)
          .effect === 'allow';
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return { ok: false, refusal: 'session_invalid' };
    }
    const runResult = tx.run(
      'DELETE FROM session WHERE id = ? AND user_id = ?',
      input.sessionId,
      requestActor.userId
    );
    return {
      ok: true,
      result: {
        kind: 'mutation',
        changes: runResult.changes,
        lastInsertRowid: runResult.lastInsertRowid,
      },
    };
  }

  const actor = 'actor' in input ? input.actor : undefined;
  if (actor) {
    if (!readCurrentSessionInTx(tx, actor, nowMs)) {
      return { ok: false, refusal: 'session_invalid' };
    }
    const targetUser =
      'userId' in input
        ? input.userId
        : input.kind === 'credential-account-create'
          ? input.record.userId
          : undefined;
    if (targetUser !== undefined && targetUser !== actor.userId) {
      return { ok: false, refusal: 'session_invalid' };
    }
  }

  switch (input.kind) {
    case 'human-create': {
      if (input.requireBootstrap && !isServerBootstrapCompleteInTx(tx)) {
        return { ok: false, refusal: 'bootstrap_incomplete' };
      }
      const r = input.record;
      tx.run(
        `INSERT INTO users (
          id, display_name, email, email_verified, image,
          created_at, updated_at, kind, last_seen_at, status, disabled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.id,
        r.displayName,
        r.email,
        r.emailVerified ? 1 : 0,
        r.image ?? null,
        r.createdAt.getTime(),
        r.updatedAt.getTime(),
        r.kind,
        r.lastSeenAt ?? null,
        r.status,
        r.disabledAt ?? null
      );
      const saved = tx.get<RawUserRow>('SELECT * FROM users WHERE id = ?', r.id);
      return { ok: true, result: { kind: 'user', record: saved ? projectUser(saved) : null } };
    }

    case 'credential-account-create': {
      if (actor) {
        const existing = tx.all<{ provider_id: string; password: string | null }>(
          'SELECT provider_id, password FROM account WHERE user_id = ? LIMIT 100',
          actor.userId
        );
        if (existing.some((row) => row.provider_id === 'credential' && row.password)) {
          return { ok: false, refusal: 'password_already_set' };
        }
      }
      const r = input.record;
      tx.run(
        `INSERT INTO account (
          id, account_id, provider_id, user_id, password, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        r.id,
        r.accountId,
        r.providerId,
        r.userId,
        r.password,
        r.createdAt.getTime(),
        r.updatedAt.getTime()
      );
      const saved = tx.get<RawAccountRow>('SELECT * FROM account WHERE id = ?', r.id);
      return {
        ok: true,
        result: { kind: 'account', record: saved ? projectAccount(saved) : null },
      };
    }

    case 'session-create': {
      if (!isCanonicalUserActiveInTx(tx, input.record.userId)) {
        return { ok: false, refusal: 'user_disabled' };
      }
      const r = input.record;
      tx.run(
        `INSERT INTO session (
          id, user_id, token, expires_at, created_at, updated_at, ip_address, user_agent
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        r.id,
        r.userId,
        r.token,
        r.expiresAt.getTime(),
        r.createdAt.getTime(),
        r.updatedAt.getTime(),
        r.ipAddress ?? null,
        r.userAgent ?? null
      );
      const saved = tx.get<RawSessionRow>('SELECT * FROM session WHERE id = ?', r.id);
      return {
        ok: true,
        result: { kind: 'session', record: saved ? projectSession(saved) : null },
      };
    }

    case 'session-refresh': {
      const updated = input.requireUnexpired
        ? tx.run(
            'UPDATE session SET expires_at = ?, updated_at = ? WHERE token = ? AND expires_at >= ?',
            input.expiresAt.getTime(),
            input.updatedAt.getTime(),
            input.token,
            nowMs
          )
        : tx.run(
            'UPDATE session SET expires_at = ?, updated_at = ? WHERE token = ?',
            input.expiresAt.getTime(),
            input.updatedAt.getTime(),
            input.token
          );
      const saved =
        updated.changes > 0
          ? tx.get<RawSessionRow>('SELECT * FROM session WHERE token = ?', input.token)
          : undefined;
      return {
        ok: true,
        result: { kind: 'session', record: saved ? projectSession(saved) : null },
      };
    }

    case 'profile-update': {
      const sets: string[] = ['updated_at = ?'];
      const params: unknown[] = [input.updatedAt.getTime()];
      if (input.displayName !== undefined) {
        sets.push('display_name = ?');
        params.push(input.displayName);
      }
      if (input.image !== undefined) {
        sets.push('image = ?');
        params.push(input.image);
      }
      params.push(input.userId);
      const updated = tx.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
      const saved =
        updated.changes > 0
          ? tx.get<RawUserRow>('SELECT * FROM users WHERE id = ?', input.userId)
          : undefined;
      return { ok: true, result: { kind: 'user', record: saved ? projectUser(saved) : null } };
    }

    case 'account-password-update': {
      if (actor) {
        const selected = tx.get<RawAccountRow>(
          'SELECT * FROM account WHERE id = ?',
          input.accountId
        );
        if (
          !selected ||
          selected.user_id !== actor.userId ||
          selected.provider_id !== 'credential' ||
          selected.account_id !== actor.userId ||
          (!input.requireUnsetPassword && !selected.password)
        ) {
          return { ok: false, refusal: 'credential_account_not_found' };
        }
        if (input.requireUnsetPassword && selected.password) {
          return { ok: false, refusal: 'password_already_set' };
        }
      }
      const updated = actor
        ? tx.run(
            `UPDATE account SET password = ?, updated_at = ?
             WHERE id = ? AND user_id = ? AND provider_id = 'credential' AND account_id = ?`,
            input.password,
            input.updatedAt.getTime(),
            input.accountId,
            actor.userId,
            actor.userId
          )
        : tx.run(
            'UPDATE account SET password = ?, updated_at = ? WHERE id = ?',
            input.password,
            input.updatedAt.getTime(),
            input.accountId
          );
      const saved =
        updated.changes > 0
          ? tx.get<RawAccountRow>('SELECT * FROM account WHERE id = ?', input.accountId)
          : undefined;
      if (actor && input.revokeActorSession) {
        tx.run('DELETE FROM session WHERE token = ?', actor.sessionToken);
      }
      return {
        ok: true,
        result: { kind: 'account', record: saved ? projectAccount(saved) : null },
      };
    }

    case 'user-passwords-update': {
      const runResult = tx.run(
        `UPDATE account SET password = ?, updated_at = ?
         WHERE user_id = ? AND provider_id = 'credential' AND account_id = ?`,
        input.password,
        input.updatedAt.getTime(),
        input.userId,
        input.userId
      );
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }

    case 'session-delete': {
      const clauses = ['token = ?'];
      const params: unknown[] = [input.token];
      if (input.requireExpired) {
        clauses.push('expires_at < ?');
        params.push(nowMs);
      }
      if (actor) {
        clauses.push('user_id = ?');
        params.push(actor.userId);
      }
      const runResult = tx.run(`DELETE FROM session WHERE ${clauses.join(' AND ')}`, ...params);
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }

    case 'user-sessions-delete': {
      const runResult =
        actor && input.retainActorSession
          ? tx.run(
              'DELETE FROM session WHERE user_id = ? AND token != ?',
              input.userId,
              actor.sessionToken
            )
          : tx.run('DELETE FROM session WHERE user_id = ?', input.userId);
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }

    case 'expired-verifications-delete': {
      const runResult = tx.run(
        'DELETE FROM verification WHERE expires_at < ?',
        input.before.getTime()
      );
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }

    case 'verification-consume': {
      const existing = tx.get<RawVerificationRow>(
        'SELECT * FROM verification WHERE id = ?',
        input.verificationId
      );
      if (existing) {
        tx.run('DELETE FROM verification WHERE id = ?', input.verificationId);
      }
      return {
        ok: true,
        result: { kind: 'verification', record: existing ? projectVerification(existing) : null },
      };
    }

    case 'verification-delete': {
      const runResult = tx.run('DELETE FROM verification WHERE identifier = ?', input.identifier);
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }

    case 'user-mark-verified': {
      const updated = tx.run(
        'UPDATE users SET email_verified = 1, updated_at = ? WHERE email = ?',
        input.updatedAt.getTime(),
        input.email
      );
      const saved =
        updated.changes > 0
          ? tx.get<RawUserRow>('SELECT * FROM users WHERE email = ?', input.email)
          : undefined;
      return { ok: true, result: { kind: 'user', record: saved ? projectUser(saved) : null } };
    }

    case 'user-address-replace': {
      const updated = tx.run(
        'UPDATE users SET email = ?, email_verified = ?, updated_at = ? WHERE id = ?',
        input.nextEmail,
        input.emailVerified ? 1 : 0,
        input.updatedAt.getTime(),
        input.userId
      );
      const saved =
        updated.changes > 0
          ? tx.get<RawUserRow>('SELECT * FROM users WHERE id = ?', input.userId)
          : undefined;
      return { ok: true, result: { kind: 'user', record: saved ? projectUser(saved) : null } };
    }

    case 'account-unlink': {
      const selected = tx.get<RawAccountRow>('SELECT * FROM account WHERE id = ?', input.accountId);
      if (!selected) {
        return { ok: true, result: { kind: 'mutation', changes: 0, lastInsertRowid: 0 } };
      }
      const current = readCurrentSessionInTx(
        tx,
        { userId: input.userId, sessionToken: input.sessionToken },
        nowMs
      );
      if (!current) {
        return { ok: false, refusal: 'session_invalid' };
      }
      if (
        input.freshAgeSeconds !== 0 &&
        nowMs - current.createdAt.getTime() >= input.freshAgeSeconds * 1000
      ) {
        return { ok: false, refusal: 'session_not_fresh' };
      }
      if (selected.user_id !== input.userId) {
        return { ok: false, refusal: 'account_not_found' };
      }
      const countRow = tx.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM account WHERE user_id = ?',
        input.userId
      );
      if ((countRow?.n ?? 0) === 1 && !input.allowUnlinkingAll) {
        return { ok: false, refusal: 'last_account' };
      }
      const runResult = tx.run('DELETE FROM account WHERE id = ?', input.accountId);
      return {
        ok: true,
        result: {
          kind: 'mutation',
          changes: runResult.changes,
          lastInsertRowid: runResult.lastInsertRowid,
        },
      };
    }
  }
}

/** Read-only snapshot of canonical users and sign-in accounts from one Core database for restore reconciliation. */
export interface RestoreBetterAuthSnapshot {
  readonly users: readonly RawUserRow[];
  readonly accounts: readonly RawAccountRow[];
}

/** Result counts and named missing users from reconciling Better Auth tables during whole-deployment restore. */
export interface ReconcileBetterAuthOnRestoreResult {
  readonly endedSessions: number;
  readonly endedVerificationCodes: number;
  readonly disabledUsers: readonly string[];
  readonly disabledUsersMissingInReplaced: readonly string[];
  readonly reconciledUserAccounts: number;
  readonly importedWorkspaceOwners: readonly string[];
}

/** Reads canonical users and sign-in accounts from one read-only Core database for restore comparison. */
export function readBetterAuthSnapshotForRestoreInTx(tx: StorageReadTx): RestoreBetterAuthSnapshot {
  const users = tx.all<RawUserRow>('SELECT * FROM users ORDER BY id');
  const accounts = tx.all<RawAccountRow>('SELECT * FROM account ORDER BY user_id, id');
  return { users, accounts };
}

function accountRowsEqual(
  left: readonly RawAccountRow[],
  right: readonly RawAccountRow[]
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.account_id !== b.account_id ||
      a.provider_id !== b.provider_id ||
      a.user_id !== b.user_id ||
      a.access_token !== b.access_token ||
      a.refresh_token !== b.refresh_token ||
      a.id_token !== b.id_token ||
      a.access_token_expires_at !== b.access_token_expires_at ||
      a.refresh_token_expires_at !== b.refresh_token_expires_at ||
      a.scope !== b.scope ||
      a.password !== b.password ||
      a.created_at !== b.created_at ||
      a.updated_at !== b.updated_at
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reconciles sessions, verification codes, canonical users, and sign-in accounts in a staged Core
 * restore database against the replaced Core snapshot (or null when Core could not be read / none).
 */
export function reconcileBetterAuthOnRestoreInTx(
  stagedTx: StorageWriteTx,
  replaced: RestoreBetterAuthSnapshot | null,
  requiredOwnerUserIds: readonly string[],
  now: Date
): ReconcileBetterAuthOnRestoreResult {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const endedSessions = stagedTx.run('DELETE FROM session').changes;
  const endedVerificationCodes = stagedTx.run('DELETE FROM verification').changes;

  if (!replaced) {
    return {
      endedSessions,
      endedVerificationCodes,
      disabledUsers: [],
      disabledUsersMissingInReplaced: [],
      reconciledUserAccounts: 0,
      importedWorkspaceOwners: [],
    };
  }

  const replacedUsersById = new Map(replaced.users.map((row) => [row.id, row]));
  const replacedAccountsByUser = new Map<string, RawAccountRow[]>();
  for (const row of replaced.accounts) {
    const existing = replacedAccountsByUser.get(row.user_id);
    if (existing) existing.push(row);
    else replacedAccountsByUser.set(row.user_id, [row]);
  }

  const stagedUsers = stagedTx.all<RawUserRow>('SELECT * FROM users ORDER BY id');
  const stagedUsersById = new Map(stagedUsers.map((row) => [row.id, row]));
  const disabledUsers: string[] = [];
  const disabledUsersMissingInReplaced: string[] = [];
  let reconciledUserAccounts = 0;

  for (const stagedUser of stagedUsers) {
    if (stagedUser.status !== 'active') continue;
    const presentUser = replacedUsersById.get(stagedUser.id);
    if (!presentUser) {
      stagedTx.run(
        `UPDATE users
         SET status = 'disabled', disabled_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
        nowIso,
        nowMs,
        stagedUser.id
      );
      disabledUsers.push(stagedUser.id);
      disabledUsersMissingInReplaced.push(stagedUser.id);
      continue;
    }
    if (presentUser.status !== 'active') {
      stagedTx.run(
        `UPDATE users
         SET status = 'disabled', disabled_at = ?, updated_at = ?
         WHERE id = ? AND status = 'active'`,
        presentUser.disabled_at ?? nowIso,
        Math.max(stagedUser.updated_at, presentUser.updated_at),
        stagedUser.id
      );
      disabledUsers.push(stagedUser.id);
      continue;
    }
    const stagedAccounts = stagedTx.all<RawAccountRow>(
      'SELECT * FROM account WHERE user_id = ? ORDER BY id',
      stagedUser.id
    );
    const presentAccounts = replacedAccountsByUser.get(stagedUser.id) ?? [];
    if (!accountRowsEqual(stagedAccounts, presentAccounts)) {
      stagedTx.run('DELETE FROM account WHERE user_id = ?', stagedUser.id);
      for (const acc of presentAccounts) {
        stagedTx.run(
          `INSERT INTO account (
             id, account_id, provider_id, user_id,
             access_token, refresh_token, id_token,
             access_token_expires_at, refresh_token_expires_at,
             scope, password, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          acc.id,
          acc.account_id,
          acc.provider_id,
          acc.user_id,
          acc.access_token,
          acc.refresh_token,
          acc.id_token,
          acc.access_token_expires_at,
          acc.refresh_token_expires_at,
          acc.scope,
          acc.password,
          acc.created_at,
          acc.updated_at
        );
      }
      reconciledUserAccounts += 1;
    }
  }

  // Ensure any post-backup Workspace owner referenced by replaced workspace_registry exists in staged users.
  const importedWorkspaceOwners: string[] = [];
  for (const ownerUserId of requiredOwnerUserIds) {
    if (stagedUsersById.has(ownerUserId)) continue;
    const presentOwner = replacedUsersById.get(ownerUserId);
    if (!presentOwner) continue;
    stagedTx.run(
      `INSERT INTO users (
         id, display_name, email, email_verified, image,
         created_at, updated_at, kind, last_seen_at, status, disabled_at, personal_workspace_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      presentOwner.id,
      presentOwner.display_name,
      presentOwner.email,
      presentOwner.email_verified,
      presentOwner.image,
      presentOwner.created_at,
      presentOwner.updated_at,
      presentOwner.kind,
      presentOwner.last_seen_at,
      presentOwner.status,
      presentOwner.disabled_at
    );
    stagedUsersById.set(ownerUserId, presentOwner);
    importedWorkspaceOwners.push(ownerUserId);
    if (presentOwner.status === 'active') {
      for (const acc of replacedAccountsByUser.get(ownerUserId) ?? []) {
        stagedTx.run(
          `INSERT INTO account (
             id, account_id, provider_id, user_id,
             access_token, refresh_token, id_token,
             access_token_expires_at, refresh_token_expires_at,
             scope, password, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          acc.id,
          acc.account_id,
          acc.provider_id,
          acc.user_id,
          acc.access_token,
          acc.refresh_token,
          acc.id_token,
          acc.access_token_expires_at,
          acc.refresh_token_expires_at,
          acc.scope,
          acc.password,
          acc.created_at,
          acc.updated_at
        );
      }
    }
  }

  return {
    endedSessions,
    endedVerificationCodes,
    disabledUsers,
    disabledUsersMissingInReplaced,
    reconciledUserAccounts,
    importedWorkspaceOwners,
  };
}
