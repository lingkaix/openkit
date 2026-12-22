import { allocateEntityId, readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';
import { isAccessTokenExpiryStrictlyFuture } from './access-token-store.js';
import type {
  ControlBootstrapConsume,
  ControlBootstrapConsumeResult,
} from './bootstrap-consume-codecs.js';
import type {
  ControlBootstrapEnsure,
  ControlBootstrapEnsureResult,
} from './bootstrap-ensure-codecs.js';
import { insertOpenKitAccessTokenRecordInTx } from './identity-tx.js';

export const BOOTSTRAP_SETTING_KEY = 'auth.bootstrap_token';
export const BOOTSTRAP_TTL_MS = 86_400_000;

/** Fixed v1 bootstrap fields retain inert annotations across consumption; lifetime and hash checks stay native. */
export const BootstrapSettingV1Schema = z
  .object({
    consumedAt: z.string().nullable(),
    expiresAt: z.string(),
    issuedAt: z.string(),
    tokenHash: z.string(),
  })
  .passthrough();

export type BootstrapSetting = z.infer<typeof BootstrapSettingV1Schema>;

/** Counts canonical users inside an off-Main storage transaction. */
export function countUsersInTx(tx: StorageReadTx): number {
  const row = tx.get<{ count: number }>('SELECT COUNT(*) AS count FROM users');
  return row?.count ?? 0;
}

/** Reads the retained bootstrap setting inside an off-Main storage transaction. */
export function readBootstrapSettingInTx(tx: StorageReadTx): BootstrapSetting | null {
  const row = tx.get<{ schemaVersion: unknown; value: string }>(
    'SELECT schema_version AS schemaVersion, value FROM server_settings WHERE key = ?',
    BOOTSTRAP_SETTING_KEY
  );
  return row
    ? readRetainedV1(row, () => BootstrapSettingV1Schema.parse(JSON.parse(row.value)))
    : null;
}

/** Writes the bootstrap setting inside an off-Main write transaction. */
function writeBootstrapSettingInTx(
  tx: StorageWriteTx,
  setting: BootstrapSetting,
  updatedAtIso: string
): void {
  tx.run(
    `INSERT INTO server_settings (key, value, updated_at, schema_version)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, schema_version = excluded.schema_version`,
    BOOTSTRAP_SETTING_KEY,
    JSON.stringify(setting),
    updatedAtIso,
    writeRetainedV1({}).schemaVersion
  );
}

/** Reports completed bootstrap independently of current administrator Token usability. */
export function isServerBootstrapCompleteInTx(tx: StorageReadTx): boolean {
  return Boolean(readBootstrapSettingInTx(tx)?.consumedAt);
}

/** Prechecks bootstrap consume preconditions in a read-only transaction before hashing or file cleanup. */
export function precheckBootstrapTokenInTx(
  tx: StorageReadTx,
  input: {
    readonly bootstrapHash: string;
    readonly tokenExpiresAt: string;
    readonly now?: string | undefined;
  }
): 'ready' | 'admin_expiry' | 'invalid' | 'unavailable' {
  const now = input.now ? new Date(input.now) : new Date();
  if (!isAccessTokenExpiryStrictlyFuture(input.tokenExpiresAt, now)) {
    return 'admin_expiry';
  }
  const setting = readBootstrapSettingInTx(tx);
  if (countUsersInTx(tx) > 0) {
    return 'unavailable';
  }
  if (
    !setting ||
    setting.consumedAt ||
    Date.parse(setting.expiresAt) <= now.getTime() ||
    setting.tokenHash !== input.bootstrapHash
  ) {
    return 'invalid';
  }
  return 'ready';
}

/** Ensures a fresh server deployment has one unconsumed bootstrap token inside a Core write tx. */
export function ensureServerBootstrapTokenInTx(
  tx: StorageWriteTx,
  input: ControlBootstrapEnsure,
  options: { readonly now?: Date | undefined; readonly ttlMs?: number | undefined } = {}
): ControlBootstrapEnsureResult {
  const now = options.now ?? new Date();
  if (countUsersInTx(tx) > 0) {
    return null;
  }
  const current = readBootstrapSettingInTx(tx);
  if (current && !current.consumedAt && Date.parse(current.expiresAt) > now.getTime()) {
    return null;
  }
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + (options.ttlMs ?? BOOTSTRAP_TTL_MS)).toISOString();
  writeBootstrapSettingInTx(
    tx,
    {
      consumedAt: null,
      expiresAt,
      issuedAt,
      tokenHash: input.tokenHash,
    },
    issuedAt
  );
  return { expiresAt, issuedAt };
}

/** Consumes the bootstrap token, creates the owner User/account/admin token, and writes auth.bootstrap.consume audit atomically. */
export function consumeServerBootstrapTokenInTx(
  tx: StorageWriteTx,
  input: ControlBootstrapConsume
): ControlBootstrapConsumeResult {
  const current = readBootstrapSettingInTx(tx);
  if (countUsersInTx(tx) > 0) {
    return { status: 'unavailable' };
  }
  const consumeNow = input.now ? new Date(input.now) : new Date();
  if (
    !current ||
    current.consumedAt ||
    Date.parse(current.expiresAt) <= consumeNow.getTime() ||
    current.tokenHash !== input.bootstrapHash
  ) {
    return { status: 'invalid' };
  }
  if (!isAccessTokenExpiryStrictlyFuture(input.tokenExpiresAt, consumeNow)) {
    return { status: 'admin_expiry' };
  }
  const consumeIso = consumeNow.toISOString();
  const consumeMs = consumeNow.getTime();
  tx.run(
    `INSERT INTO users (
        id,
        display_name,
        email,
        email_verified,
        image,
        created_at,
        updated_at,
        kind,
        last_seen_at
      )
       VALUES (?, ?, ?, 0, NULL, ?, ?, 'human', ?)`,
    input.ownerUserId,
    input.displayName,
    input.email.toLowerCase(),
    consumeMs,
    consumeMs,
    null
  );
  tx.run(
    `INSERT INTO account (
        id,
        account_id,
        provider_id,
        user_id,
        password,
        created_at,
        updated_at
      )
       VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
    allocateEntityId('acct'),
    input.ownerUserId,
    input.ownerUserId,
    input.passwordHash,
    consumeMs,
    consumeMs
  );
  writeBootstrapSettingInTx(tx, { ...current, consumedAt: consumeIso }, consumeIso);

  const record = insertOpenKitAccessTokenRecordInTx(tx, {
    ...input.administrator,
    expiresAt: input.tokenExpiresAt,
    issuedAt: consumeIso,
    ownerUserId: input.ownerUserId,
    scope: 'server-admin',
    workspaceIds: [],
  });

  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId: null,
      action: 'auth.bootstrap.consume',
      category: 'system',
      actor: null,
      outcome: 'succeeded',
      resource: `auth-token:${record.tokenId}`,
      severity: 'info',
      now: consumeNow,
      summary: `Bootstrap token consumed for owner ${record.ownerUserId}.`,
    })
  );

  return {
    record,
    status: 'consumed',
  };
}

/** Direct CoreDb wrapper retained for existing native ensure tests. */
export function applyControlBootstrapEnsure(
  coreDb: CoreDb,
  input: ControlBootstrapEnsure
): ControlBootstrapEnsureResult {
  if (coreDb.scope !== 'core' || !coreDb.sqlite.inTransaction) {
    throw new Error('Bootstrap ensure requires an open Core transaction.');
  }
  const txAdapter: StorageWriteTx = {
    get: <T>(sqlText: string, ...params: unknown[]) =>
      coreDb.sqlite.prepare(sqlText).get(...params) as T | undefined,
    all: <T>(sqlText: string, ...params: unknown[]) =>
      coreDb.sqlite.prepare(sqlText).all(...params) as T[],
    run: (sqlText: string, ...params: unknown[]) => {
      const result = coreDb.sqlite.prepare(sqlText).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
  };
  return ensureServerBootstrapTokenInTx(txAdapter, input);
}
