import { OperationError } from '../operation-error.js';
import type { CoreDb } from '../storage/db.js';
import type { ControlAccessTokenRunSubject } from './access-token.js';
import {
  type OpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './access-token-store.js';

type RunBoundNativeLiveness = (subject: ControlAccessTokenRunSubject, now: string) => boolean;

/**
 * The security-trigger honey-credential issuance feature is disabled in this cut.
 * Fails closed with a typed refusal rather than silently issuing run-bound tokens.
 */
export function issueRunBoundAccessTokenInDb(
  _db: CoreDb,
  _plan: unknown,
  _material: { readonly tokenHash: string; readonly materialVersion: number }
): never {
  throw new OperationError(
    'feature_disabled',
    'Security-trigger run-bound credential issuance is disabled.',
    501
  );
}

/** Fail-closed handler for any retained run-bound credential: revokes it and never authorizes use. */
export function observeRunBoundAccessTokenInDb(
  db: CoreDb,
  token: OpenKitAccessTokenRecord,
  _native?: RunBoundNativeLiveness
): void {
  if (!token.runSubject) return;
  revokeOpenKitAccessTokenRecord(db, token.tokenId);
}
