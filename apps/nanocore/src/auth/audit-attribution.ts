import type { AuditEvent } from '@openkit/protocol';
import type { OpenKitAccessTokenRecord } from './access-token-store.js';
import type { Actor } from './identity.js';

/** Keeps authentication method and the presented Token or canonical browser session record id, never credential material. */
export function auditAuthenticationFromActor(
  actor: Actor
): NonNullable<AuditEvent['authentication']> {
  return {
    credentialKind: actor.kind,
    credentialId:
      actor.kind === 'token'
        ? (actor.tokenId ?? null)
        : actor.kind === 'session'
          ? (actor.sessionId ?? actor.adminTokenId ?? null)
          : null,
  };
}

/** Presenting an administrator credential identifies the operator, regardless of its current grant. */
export function accessTokenActor(token: OpenKitAccessTokenRecord) {
  return token.scope === 'server-admin' || token.principalRef
    ? {
        kind: 'integration' as const,
        id: token.principalRef?.id ?? token.tokenId,
        responsibleUserId: token.ownerUserId,
      }
    : { kind: 'user' as const, id: token.ownerUserId };
}
