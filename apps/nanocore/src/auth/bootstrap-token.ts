import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId, readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { hashPassword } from 'better-auth/crypto';
import type { StorageWriteTx } from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
  isOpenKitAccessTokenSecret,
} from './access-token.js';
import {
  isAccessTokenExpiryStrictlyFuture,
  type OpenKitAccessTokenIssueResult,
} from './access-token-store.js';
import type {
  ControlBootstrapConsume,
  ControlBootstrapConsumeResult,
} from './bootstrap-consume-codecs.js';
import {
  BOOTSTRAP_SETTING_KEY,
  BOOTSTRAP_TTL_MS,
  type BootstrapSetting,
  BootstrapSettingV1Schema,
  consumeServerBootstrapTokenInTx,
} from './bootstrap-ensure-native.js';
import {
  consumeServerBootstrapTokenOffMain,
  precheckBootstrapTokenOffMain,
} from './identity-storage.js';

/** One-time server bootstrap token emission. */
export interface ServerBootstrapTokenIssue {
  /** Plaintext bootstrap token shown exactly once through the operator channel. */
  token: string;
  /** Issue timestamp. */
  issuedAt: string;
  /** Expiration timestamp. */
  expiresAt: string;
}

/** Prepared ENSURE material for the native deciding section; never a plaintext credential. */
export interface PreparedServerBootstrapToken {
  readonly tokenHash: string;
}

/** Original issuance facts without the Main-owned one-time secret. */
export type ServerBootstrapTokenIssueMetadata = Omit<ServerBootstrapTokenIssue, 'token'>;

/** Server bootstrap emission file summary. */
export interface ServerBootstrapTokenEmission {
  /** File path that received the one-time operator emission. */
  path: string;
}

/** Input for consuming one server bootstrap token. */
export interface ConsumeServerBootstrapTokenInput {
  /** Plaintext bootstrap token. */
  token: string;
  /** Owner user id to create. */
  ownerUserId: string;
  /** Owner display name. */
  displayName: string;
  /** Owner email used for Browser sign-in. */
  email: string;
  /** Owner Browser sign-in password. */
  password: string;
  /** Expiration timestamp for the returned server-admin token. */
  tokenExpiresAt: string;
  /** Current time. */
  now?: Date;
}

/** Server bootstrap consume result. */
export type ConsumeServerBootstrapTokenResult =
  | ({ status: 'consumed' } & OpenKitAccessTokenIssueResult)
  | { status: 'admin_expiry' | 'invalid' | 'unavailable' };

/** Ensures a fresh server-mode deployment has one unconsumed bootstrap token (CoreDb helper). */
export function ensureServerBootstrapToken(
  coreDb: CoreDb,
  options: { now?: Date; ttlMs?: number },
  prepared: PreparedServerBootstrapToken
): ServerBootstrapTokenIssueMetadata | null;
export function ensureServerBootstrapToken(
  coreDb: CoreDb,
  options?: { now?: Date; ttlMs?: number }
): ServerBootstrapTokenIssue | null;
export function ensureServerBootstrapToken(
  coreDb: CoreDb,
  options: { now?: Date; ttlMs?: number } = {},
  prepared?: PreparedServerBootstrapToken
): ServerBootstrapTokenIssue | ServerBootstrapTokenIssueMetadata | null {
  const now = options.now ?? new Date();
  if (countUsers(coreDb) > 0) {
    return null;
  }

  const current = readBootstrapSetting(coreDb);
  if (current && !current.consumedAt && Date.parse(current.expiresAt) > now.getTime()) {
    return null;
  }

  const token = prepared ? '' : createOpenKitAccessTokenSecret();
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + (options.ttlMs ?? BOOTSTRAP_TTL_MS)).toISOString();
  writeBootstrapSetting(coreDb, {
    consumedAt: null,
    expiresAt,
    issuedAt,
    tokenHash: prepared ? prepared.tokenHash : hashOpenKitAccessTokenSecret(token),
  });

  return prepared ? { expiresAt, issuedAt } : { expiresAt, issuedAt, token };
}

/** Reports completed bootstrap independently of current administrator Token usability. */
export function isServerBootstrapComplete(coreDb: CoreDb): boolean {
  return Boolean(readBootstrapSetting(coreDb)?.consumedAt);
}

/** Writes the one-time bootstrap token to an owner-only operator file. */
export function writeServerBootstrapTokenEmission(
  dataRoot: string,
  issue: ServerBootstrapTokenIssue
): ServerBootstrapTokenEmission {
  const emission = writeServerBootstrapTokenFile(
    dataRoot,
    [
      'OpenKit server bootstrap credential. This owner-only file contains the one-time value in plaintext.',
      `Expires at: ${issue.expiresAt}`,
      `Token: ${issue.token}`,
      '',
    ].join('\n')
  );
  console.warn(
    `OpenKit server bootstrap credential delivered through its one-time owner-readable file. It expires at ${issue.expiresAt} and cannot be recovered from NanoCore.`
  );

  return emission;
}

/** Shares the existing owner-only delivery write for emission and consumed-material clearing. */
function writeServerBootstrapTokenFile(
  dataRoot: string,
  contents: string
): ServerBootstrapTokenEmission {
  const root = resolveDataRootPath(dataRoot, 'server', 'files', 'auth');
  const path = join(root, 'bootstrap-token.txt');
  mkdirSync(root, { recursive: true });
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path };
}

/**
 * Consumes a server bootstrap token off-Main and returns the first server-admin token.
 *
 * Prechecks expiry/hash/user-count off-Main before password hashing, re-checks after hashing,
 * clears the operator emission file before committing, and executes the atomic Core write off-Main.
 */
export async function consumeServerBootstrapToken(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: ConsumeServerBootstrapTokenInput
): Promise<ConsumeServerBootstrapTokenResult> {
  const now = input.now ?? new Date();
  if (!isAccessTokenExpiryStrictlyFuture(input.tokenExpiresAt, now)) {
    return { status: 'admin_expiry' };
  }
  if (!isOpenKitAccessTokenSecret(input.token)) {
    return { status: 'invalid' };
  }
  const bootstrapHash = hashOpenKitAccessTokenSecret(input.token);
  const initialPrecheck = await precheckBootstrapTokenOffMain(coreDb.dataRoot, {
    bootstrapHash,
    tokenExpiresAt: input.tokenExpiresAt,
    now: now.toISOString(),
  });
  if (initialPrecheck !== 'ready') {
    return { status: initialPrecheck };
  }

  const passwordHash = await hashPassword(input.password);
  const consumeNow = input.now ?? new Date();
  const postHashPrecheck = await precheckBootstrapTokenOffMain(coreDb.dataRoot, {
    bootstrapHash,
    tokenExpiresAt: input.tokenExpiresAt,
    now: consumeNow.toISOString(),
  });
  if (postHashPrecheck !== 'ready') {
    return { status: postHashPrecheck };
  }

  // Clear delivery material before database writes so cleanup failure cannot discard an issued credential.
  try {
    writeServerBootstrapTokenFile(coreDb.dataRoot, '');
  } catch {
    return { status: 'unavailable' };
  }

  const tokenId = allocateEntityId('tok');
  const secret = createOpenKitAccessTokenSecret();
  const result = await consumeServerBootstrapTokenOffMain(coreDb.dataRoot, {
    bootstrapHash,
    ownerUserId: input.ownerUserId,
    displayName: input.displayName,
    email: input.email,
    passwordHash,
    tokenExpiresAt: input.tokenExpiresAt,
    administrator: { tokenId, tokenHash: hashOpenKitAccessTokenSecret(secret) },
    now: consumeNow.toISOString(),
  });
  return result.status === 'consumed' ? { ...result, secret, tokenId } : result;
}

/** Direct CoreDb wrapper retained for synchronous tests. */
export function applyControlBootstrapConsume(
  coreDb: CoreDb,
  input: ControlBootstrapConsume
): ControlBootstrapConsumeResult {
  if (coreDb.scope !== 'core' || !coreDb.sqlite.inTransaction) {
    throw new Error('Bootstrap consume requires an open Core transaction.');
  }
  try {
    writeServerBootstrapTokenFile(coreDb.dataRoot, '');
  } catch {
    return { status: 'unavailable' };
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
  return consumeServerBootstrapTokenInTx(txAdapter, input);
}

function countUsers(coreDb: CoreDb): number {
  return (coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number })
    .count;
}

function readBootstrapSetting(coreDb: CoreDb): BootstrapSetting | null {
  const row = coreDb.sqlite
    .prepare('SELECT schema_version AS schemaVersion, value FROM server_settings WHERE key = ?')
    .get(BOOTSTRAP_SETTING_KEY) as { schemaVersion: unknown; value: string } | undefined;

  return row
    ? readRetainedV1(row, () => BootstrapSettingV1Schema.parse(JSON.parse(row.value)))
    : null;
}

function writeBootstrapSetting(coreDb: CoreDb, setting: BootstrapSetting): void {
  coreDb.sqlite
    .prepare(
      `INSERT INTO server_settings (key, value, updated_at, schema_version)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, schema_version = excluded.schema_version`
    )
    .run(
      BOOTSTRAP_SETTING_KEY,
      JSON.stringify(setting),
      new Date().toISOString(),
      writeRetainedV1({}).schemaVersion
    );
}
