import type { OperationInput } from '@openkit/app-api-schemas';
import { isEntityId } from '@openkit/protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { CoreDb } from '../storage/db.js';

export interface CanonicalUserLookupRow {
  readonly userId: string;
  readonly displayName: string | null;
  readonly status: 'active' | 'disabled';
}

/** Returns a trimmed non-empty label that never falls back to an ID or discloses an email address. */
export function safeDisplayLabel(
  name: string | null | undefined,
  fallbackId: string
): string | null {
  const text = name?.trim();
  return text && text !== fallbackId && !text.includes('@') ? text : null;
}

/** Returns the safe display label of a canonical human user only while that account is active. */
export function activeUserDisplayName(
  user: CanonicalUserLookupRow | null | undefined,
  userId: string
): string | null {
  if (!user || user.status !== 'active') return null;
  return safeDisplayLabel(user.displayName, userId);
}

/** Looks up one unambiguous human user inside a read-only storage transaction. */
export function lookupCanonicalUserInTx(
  tx: StorageReadTx,
  selector: OperationInput<'user.lookup'>['selector']
): CanonicalUserLookupRow | undefined {
  let rows: CanonicalUserLookupRow[];
  if ('targetUserId' in selector) {
    rows = tx.all<CanonicalUserLookupRow>(
      `SELECT id AS userId, CASE WHEN instr(display_name, '@') = 0 THEN display_name END AS displayName, status
       FROM users WHERE kind = 'human' AND id = ? LIMIT 2`,
      selector.targetUserId
    );
  } else if ('email' in selector) {
    rows = tx.all<CanonicalUserLookupRow>(
      `SELECT id AS userId, CASE WHEN instr(display_name, '@') = 0 THEN display_name END AS displayName, status
       FROM users WHERE kind = 'human' AND lower(trim(email)) = ? LIMIT 2`,
      selector.email.trim().toLowerCase()
    );
  } else {
    rows = tx.all<CanonicalUserLookupRow>(
      `SELECT id AS userId, CASE WHEN instr(display_name, '@') = 0 THEN display_name END AS displayName, status
       FROM users WHERE kind = 'human' AND display_name = ? LIMIT 2`,
      selector.displayName
    );
  }
  return rows.length === 1 ? rows[0] : undefined;
}

/** What the store knows about why one person can or cannot sign in. */
export interface SignInFacts {
  readonly account: CanonicalUserLookupRow | null;
  readonly hasPassword: boolean;
  /** The current registration invitation for this address, also after it expired. */
  readonly invitation: { readonly expiresAt: string } | null;
  /** The address that sign-in uses. It stays inside Core. */
  readonly email: string | null;
}

/** Reads the sign-in facts of one person from one snapshot; the selector means the same as in the lookup. */
export function readSignInFactsInTx(
  tx: StorageReadTx,
  selector: OperationInput<'user.lookup'>['selector']
): SignInFacts {
  const account = lookupCanonicalUserInTx(tx, selector) ?? null;
  const stored = account
    ? tx.get<{ readonly email: string | null; readonly hasPassword: 0 | 1 }>(
        `SELECT email, EXISTS (
           SELECT 1 FROM account
           WHERE user_id = users.id AND provider_id = 'credential' AND password IS NOT NULL
         ) AS hasPassword FROM users WHERE id = ?`,
        account.userId
      )
    : undefined;
  const email = (stored?.email ?? ('email' in selector ? selector.email : null))
    ?.trim()
    .toLowerCase();
  const invitation = email
    ? tx.get<{ readonly expiresAt: number }>(
        `SELECT expires_at AS expiresAt FROM verification
         WHERE identifier LIKE 'registration:%' AND value = ?`,
        email
      )
    : undefined;
  return {
    account,
    hasPassword: stored?.hasPassword === 1,
    invitation: invitation ? { expiresAt: new Date(invitation.expiresAt).toISOString() } : null,
    email: email || null,
  };
}

/** Checks canonical active user status inside a read-only storage transaction. */
export function isCanonicalUserActiveInTx(tx: StorageReadTx, userId: string): boolean {
  if (!isEntityId('usr', userId)) return false;
  const row = tx.get<{ readonly status: 'active' | 'disabled' }>(
    'SELECT status FROM users WHERE id = ?',
    userId
  );
  return row?.status === 'active';
}

/**
 * Checks the single canonical user-status authority.
 *
 * @param coreDb Open Core database handles.
 * @param userId Canonical user id.
 * @returns True only when the canonical user exists and is active.
 */
export function isCanonicalUserActive(coreDb: CoreDb, userId: string): boolean {
  if (!isEntityId('usr', userId)) return false;
  const row = coreDb.sqlite.prepare('SELECT status FROM users WHERE id = ?').get(userId) as
    | { status: 'active' | 'disabled' }
    | undefined;

  return row?.status === 'active';
}
