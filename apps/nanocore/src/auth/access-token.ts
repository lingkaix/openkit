import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type OpenKitAccessTokenScope,
  OpenKitAccessTokenScopeSchema,
} from '@openkit/protocol/retained';
import { WorkerLineageSchema } from '@openkit/worker-protocol';
import { z } from 'zod';

export type { OpenKitAccessTokenScope } from '@openkit/protocol/retained';

/** Identity-owned zero-grant Automation subject; never an issuer or Kernel principal. */
export const ControlAccessTokenRunSubjectSchema = z
  .object({
    kind: z.literal('automation'),
    id: z.string().min(1),
    responsibleUserId: z.string().min(1),
    grants: z.tuple([]),
    lineage: WorkerLineageSchema,
    attemptId: z.string().min(1),
    planId: z.string().min(1),
    grantId: z.string().min(1),
    referenceId: z.string().min(1),
    materialVersion: z.number().int().positive(),
    receiptId: z.string().min(1),
  })
  .strict();
export type ControlAccessTokenRunSubject = z.infer<typeof ControlAccessTokenRunSubjectSchema>;

/** Private canonical issuance link, never a caller-supplied grant or a session lifetime. */
export const ControlAccessTokenIssuerRefSchema = z
  .object({ kind: z.enum(['user', 'token']), id: z.string().min(1) })
  .strict();
export type ControlAccessTokenIssuerRef = z.infer<typeof ControlAccessTokenIssuerRefSchema>;

const integration = { kind: z.literal('integration'), id: z.string().min(1) };

/** A Channel and the digest over both of its confirmed ends. */
export const ChannelEndsSchema = z.strictObject({
  id: z.string().min(1),
  ends: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});

/** A bound Channel and an operations delegation are mutually exclusive integration principals. */
export const ControlAccessTokenPrincipalRefSchema = z.union([
  z.strictObject({
    ...integration,
    delegation: z.literal('operations').optional(),
    channel: z.never().optional(),
  }),
  z.strictObject({
    ...integration,
    channel: ChannelEndsSchema,
    delegation: z.never().optional(),
  }),
]);
export type ControlAccessTokenPrincipalRef = z.infer<typeof ControlAccessTokenPrincipalRefSchema>;

/** Exact token identity/hash proof; no bearer or authorization decision crosses the wire. */
export const ControlAccessTokenVerificationSchema = z
  .object({
    tokenId: z.string().min(1),
    expectedHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    now: z.iso.datetime().optional(),
    channel: z.string().optional(),
    source: z.string().optional(),
  })
  .strict();

/** Closed redacted record projection; no hash or bearer can return. */
export const ControlAccessTokenVerificationResultSchema = z
  .object({
    tokenId: z.string(),
    ownerUserId: z.string(),
    issuerRef: ControlAccessTokenIssuerRefSchema.nullable(),
    principalRef: ControlAccessTokenPrincipalRefSchema.nullable(),
    runSubject: ControlAccessTokenRunSubjectSchema.nullable(),
    scope: OpenKitAccessTokenScopeSchema,
    workspaceIds: z.array(z.string()),
    status: z.enum(['active', 'expired', 'revoked', 'rotated']),
    issuedAt: z.string(),
    expiresAt: z.string(),
    revokedAt: z.string().nullable(),
    predecessorTokenId: z.string().nullable(),
    rotatedGraceExpiresAt: z.string().nullable(),
    lastUsedAt: z.string().nullable(),
    lastUsedChannel: z.string().nullable(),
    lastUsedSource: z.string().nullable(),
  })
  .strict()
  .nullable();

/** Fixed prefix for OpenKit server-issued access-token secrets. */
export const OPENKIT_ACCESS_TOKEN_PREFIX = 'okt_';

const ACCESS_TOKEN_RANDOM_BYTES = 32;
const TOKEN_PATTERN = /^okt_[A-Za-z0-9_-]+$/;

/** Durable OpenKit access-token status values. */
export type OpenKitAccessTokenStatus = 'active' | 'expired' | 'revoked' | 'rotated';

/** Normalized OpenKit access-token scope binding. */
export interface OpenKitAccessTokenScopeBinding {
  /** Token scope. */
  scope: OpenKitAccessTokenScope;
  /** Workspace ids bound to workspace-scoped tokens. */
  workspaceIds: string[];
}

/** Minimal durable token state needed for auth-layer usability checks. */
export interface OpenKitAccessTokenUsabilityInput {
  /** Current token status. */
  status: OpenKitAccessTokenStatus;
  /** Expiration timestamp. */
  expiresAt: string;
  /** Optional rotation grace expiration timestamp. */
  rotatedGraceExpiresAt?: string | null | undefined;
}

/** Result of checking whether a token record may authenticate a request. */
export type OpenKitAccessTokenUsability =
  | { usable: true }
  | { reason: 'expired' | 'revoked' | 'rotated'; usable: false };

/**
 * Creates one opaque OpenKit access-token secret.
 *
 * @returns URL-safe token secret with the `okt_` prefix.
 */
export function createOpenKitAccessTokenSecret(): string {
  return `${OPENKIT_ACCESS_TOKEN_PREFIX}${randomBytes(ACCESS_TOKEN_RANDOM_BYTES).toString('base64url')}`;
}

/**
 * Checks whether a value has the OpenKit access-token secret shape.
 *
 * @param value Candidate value.
 * @returns True when the value is an `okt_` URL-safe token secret.
 */
export function isOpenKitAccessTokenSecret(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/**
 * Hashes an OpenKit access-token secret for durable storage.
 *
 * @param secret Plaintext token secret.
 * @returns Versioned SHA-256 token hash.
 */
export function hashOpenKitAccessTokenSecret(secret: string): string {
  if (!isOpenKitAccessTokenSecret(secret)) {
    throw new Error('OpenKit access token secret must use the okt_ prefix.');
  }

  return `sha256:${createHash('sha256').update(secret).digest('hex')}`;
}

/**
 * Verifies one presented token secret against a stored token hash.
 *
 * @param secret Presented token secret.
 * @param expectedHash Stored versioned token hash.
 * @returns True when the secret matches the stored hash.
 */
export function verifyOpenKitAccessTokenSecret(secret: string, expectedHash: string): boolean {
  if (!isOpenKitAccessTokenSecret(secret) || !expectedHash.startsWith('sha256:')) {
    return false;
  }

  const actual = Buffer.from(hashOpenKitAccessTokenSecret(secret));
  const expected = Buffer.from(expectedHash);

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Known refusal of a human token's scope binding; storage and unexpected failures remain unclassified. */
export class AccessTokenScopeError extends Error {}

/**
 * Normalizes and validates one access-token scope binding.
 *
 * @param scope Token scope.
 * @param workspaceIds Workspace ids bound to workspace-scoped tokens.
 * @returns Normalized scope binding.
 */
export function normalizeOpenKitAccessTokenScope(
  scope: OpenKitAccessTokenScope,
  workspaceIds: readonly string[]
): OpenKitAccessTokenScopeBinding {
  const uniqueWorkspaceIds = [...new Set(workspaceIds.map((id) => id.trim()).filter(Boolean))];

  if (scope === 'server-admin' || scope === 'user') {
    if (uniqueWorkspaceIds.length > 0) {
      throw new AccessTokenScopeError(`${scope} tokens must not carry workspace bindings.`);
    }

    return { scope, workspaceIds: [] };
  }

  if (uniqueWorkspaceIds.length === 0) {
    throw new AccessTokenScopeError(`${scope} tokens must bind at least one workspace id.`);
  }

  return { scope, workspaceIds: uniqueWorkspaceIds };
}

/**
 * Evaluates whether one token record may authenticate now.
 *
 * @param token Token status and expiry fields.
 * @param now Current time.
 * @returns Usability result for auth-layer verification.
 */
export function evaluateOpenKitAccessTokenUsability(
  token: OpenKitAccessTokenUsabilityInput,
  now = new Date()
): OpenKitAccessTokenUsability {
  if (token.status === 'revoked') {
    return { reason: 'revoked', usable: false };
  }

  if (Date.parse(token.expiresAt) <= now.getTime()) {
    return { reason: 'expired', usable: false };
  }

  if (token.status === 'rotated') {
    const grace = token.rotatedGraceExpiresAt ? Date.parse(token.rotatedGraceExpiresAt) : 0;
    return grace > now.getTime() ? { usable: true } : { reason: 'rotated', usable: false };
  }

  if (token.status === 'expired') {
    return { reason: 'expired', usable: false };
  }

  return { usable: true };
}
