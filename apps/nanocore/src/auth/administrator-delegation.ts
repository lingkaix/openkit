import { sql } from 'drizzle-orm';
import type { CoreDb } from '../storage/db.js';
import type { ControlAccessTokenPrincipalRef } from './access-token.js';
import {
  getOpenKitAccessTokenRecord,
  type OpenKitAccessTokenRecord,
  readCurrentOpenKitAccessTokenLineage,
} from './access-token-store.js';
import type { Actor } from './identity.js';

export { readBootstrapAuthorityOffMain } from './identity-storage.js';

/** The original ceremony names the exact bootstrap credential, even when several belong to the same owner. */
export function readBootstrapAuthority(coreDb: CoreDb, actor: Actor) {
  const original = coreDb.db.all<{
    tokenId: string;
    ownerUserId: string;
  }>(sql`SELECT t.token_id AS tokenId, t.owner_user_id AS ownerUserId
      FROM openkit_access_tokens t JOIN audit_events a ON a.resource = 'auth-token:' || t.token_id
      WHERE a.action='auth.bootstrap.consume' AND a.outcome='succeeded' AND t.scope='server-admin'
      LIMIT 2`);
  const bootstrap = original.length === 1 ? original[0] : undefined;
  return {
    owner: bootstrap?.ownerUserId === actor.userId,
    bootstrap: !!bootstrap && bootstrap.tokenId === actor.tokenId,
  };
}

export function eligibleDelegationTarget(
  coreDb: CoreDb,
  actor: Actor,
  target: OpenKitAccessTokenRecord,
  enabled: boolean
): boolean {
  return (
    target.ownerUserId === actor.userId &&
    target.scope === 'server-admin' &&
    !target.runSubject &&
    (!target.principalRef || target.principalRef.delegation === 'operations') &&
    (!enabled ||
      (target.status === 'active' && !!readCurrentOpenKitAccessTokenLineage(coreDb, target)))
  );
}

/** In-place owner action. No grant is inherited by a replacement credential or manufactured during upgrade. */
export function setOperationsDelegation(
  coreDb: CoreDb,
  actor: Actor,
  tokenId: string,
  enabled: boolean
): boolean {
  const target = getOpenKitAccessTokenRecord(coreDb, tokenId);
  if (!target || !eligibleDelegationTarget(coreDb, actor, target, enabled)) return false;
  const binding: ControlAccessTokenPrincipalRef | null = enabled
    ? { kind: 'integration', id: target.tokenId, delegation: 'operations' }
    : null;
  coreDb.db.run(
    sql`UPDATE openkit_access_tokens SET principal_ref_json=${binding ? JSON.stringify(binding) : null} WHERE token_id=${tokenId}`
  );
  return true;
}
