import type { CoreDb } from '../storage/db.js';
import { getWorkspaceMember, resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';
import {
  evaluateOpenKitAccessTokenUsability,
  hashOpenKitAccessTokenSecret,
  isOpenKitAccessTokenSecret,
} from './access-token.js';
import {
  createOpenKitAccessTokenRecord,
  isAccessTokenExpiryStrictlyFuture,
  listOpenKitAccessTokenRecords,
  readCurrentOpenKitAccessTokenLineage,
  recordVerifiedOpenKitAccessTokenUse,
  revokeOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { actorFromRequest, actorFromSession, ensureLocalUser } from './identity.js';
import { bindIdentityPort, type IdentityPort } from './identity-port.js';

/** Composition wiring binding NanoCore's existing authentication, token, and membership functions to P04 `IdentityPort`. */
export function createProductionIdentityPort(coreDb: CoreDb): IdentityPort {
  return bindIdentityPort({
    actorFromRequest,
    actorFromSession,
    ensureLocalUser: () => ensureLocalUser(coreDb),
    isExpiryStrictlyFuture: isAccessTokenExpiryStrictlyFuture,
    issueToken: (input) => createOpenKitAccessTokenRecord(coreDb, input),
    revokeToken: (tokenId, now) => revokeOpenKitAccessTokenRecord(coreDb, tokenId, now),
    listTokens: () => listOpenKitAccessTokenRecords(coreDb),
    verifyBearerToken({ secret, channel, now }) {
      if (!isOpenKitAccessTokenSecret(secret)) {
        return { ok: false, reason: 'unauthenticated' };
      }
      const expectedHash = hashOpenKitAccessTokenSecret(secret);
      const candidates = listOpenKitAccessTokenRecords(coreDb);
      for (const candidate of candidates) {
        const verified = recordVerifiedOpenKitAccessTokenUse(coreDb, {
          tokenId: candidate.tokenId,
          expectedHash,
          channel: channel ?? 'api',
          ...(now ? { now: now.toISOString() } : {}),
        });
        if (verified) {
          const lineage = readCurrentOpenKitAccessTokenLineage(coreDb, verified, now ?? new Date());
          if (!lineage) {
            return { ok: false, reason: 'credential_revoked' };
          }
          return {
            ok: true,
            actor: {
              userId: verified.ownerUserId,
              kind: 'token',
              tokenId: verified.tokenId,
              tokenScope: verified.scope,
              tokenWorkspaceIds: verified.workspaceIds,
            },
            record: verified,
          };
        }
        const usability = evaluateOpenKitAccessTokenUsability(candidate, now ?? new Date());
        if (!usability.usable && candidate.status !== 'active') {
        }
      }
      return { ok: false, reason: 'unauthenticated' };
    },
    readMembership(workspaceId, userId) {
      return {
        member: getWorkspaceMember(coreDb, workspaceId, userId),
        activeRelation: resolveWorkspaceMembershipRelation(coreDb, workspaceId, userId),
      };
    },
  });
}
