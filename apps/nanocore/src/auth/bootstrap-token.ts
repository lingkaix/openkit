import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { hashPassword } from 'better-auth/crypto';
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
