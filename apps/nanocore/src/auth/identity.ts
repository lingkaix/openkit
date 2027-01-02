import { isEntityId } from '@openkit/protocol';
import type { CoreMode } from '../config/mode.js';
import {
  evaluateNanoHostTransportTokenUsability,
  type NanoHostTransportTokenUsabilityInput,
} from '../hosts/nanohost-transport-token.js';
import type { CoreDb } from '../storage/db.js';
import type { OpenKitAccessTokenScope } from './access-token.js';
import { activeUserDisplayName } from './canonical-user-records.js';
import {
  lookupCanonicalUserOffMain,
  type NanoHostTokenPostureSummary,
  summarizeUsableTokenLifetimes,
} from './identity-storage.js';

/**
 * Request actor used by the NanoCore auth facade.
 */
export interface Actor {
  /** Trusted per-invocation self projection, never a Token attribute or caller input. */
  readonly selfMemoryAccess?: 'read' | 'create';
  /** Stable user id for request ownership. */
  userId: string;
  /** Actor source kind. */
  kind: 'local' | 'session' | 'token';
  /** Canonical browser authentication-session record id when supplied by authentication. */
  sessionId?: string;
  /** Durable token id when the actor authenticated with an OpenKit access token. */
  tokenId?: string;
  /** Access-token scope when the actor authenticated with an OpenKit access token. */
  tokenScope?: OpenKitAccessTokenScope;
  /** Workspace ids bound to the authenticating token. */
  tokenWorkspaceIds?: string[];
  /** Non-secret selected or default server-admin token id for derived session administration. */
  adminTokenId?: string;
}

/** Authenticated current responsibility; a runtime process is mapped to a User, never an NGAC element. */
export type ThreadPolicyActor =
  | { readonly kind: 'user'; readonly userId: string }
  | {
      readonly kind: 'agent';
      readonly userId: string;
      readonly agentId: string;
      readonly processId: string;
    };

/** Checks whether one actor may administer deployment-wide state. */
export function isDeploymentAdminActor(actor: Actor | undefined): boolean {
  if (!actor) return false;
  if (actor.kind === 'local') return true;
  if (actor.kind === 'token' && actor.tokenScope === 'server-admin') return true;
  return actor.kind === 'session' && Boolean(actor.adminTokenId);
}

/** Resolves the request actor for the current auth mode. */
export function actorFromRequest(_request: Request, mode: CoreMode, localUserId: string): Actor {
  if (mode !== 'local' || !isEntityId('usr', localUserId)) {
    throw new Error('Canonical local User authority is unavailable.');
  }
  return { userId: localUserId, kind: 'local' };
}

/** Minimal Better Auth session shape needed by the identity facade. */
export interface AuthSessionIdentity {
  /** Non-secret session record identity, separate from its cookie or bearer value. */
  session?: { id: string };
  /** Better Auth user payload. */
  user: {
    /** Authenticated user id. */
    id: string;
  };
}

/** Converts a Better Auth session payload into the internal actor shape. */
export function actorFromSession(session: AuthSessionIdentity): Actor {
  if (!isEntityId('usr', session.user.id)) {
    throw new Error('Canonical session User authority is unavailable.');
  }
  return {
    userId: session.user.id,
    kind: 'session',
    ...(isEntityId('auth', session.session?.id) ? { sessionId: session.session!.id } : {}),
  };
}

/** Reads the unique recorded local User without creating or changing its lifecycle. */
export function getLocalUserId(coreDb: CoreDb): string {
  const rows = coreDb.sqlite.prepare("SELECT id FROM users WHERE kind = 'local'").all() as Array<{
    id: string;
  }>;
  if (rows.length !== 1 || !isEntityId('usr', rows[0]?.id)) {
    throw new Error('Canonical local User authority is missing or ambiguous.');
  }
  return rows[0]!.id;
}

/** Looks up safe display names for active canonical human users once per unique user ID. */
export async function lookupActiveDisplayNamesOffMain(
  dataRoot: string,
  userIds: Iterable<string>
): Promise<ReadonlyMap<string, string | null>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();
  const entries = await Promise.all(
    unique.map(async (userId) => {
      const user = await lookupCanonicalUserOffMain(dataRoot, { targetUserId: userId });
      return [userId, activeUserDisplayName(user, userId)] as const;
    })
  );
  return new Map(entries);
}

/** Summarizes usable NanoHost transport tokens by total lifetime (>90d) and remaining expiry (<=14d). */
export function summarizeNanoHostTokensPosture(
  tokens: readonly (NanoHostTransportTokenUsabilityInput & { readonly issuedAt: string })[],
  now = new Date()
): NanoHostTokenPostureSummary {
  const { usableCount, longLivedCount, expiringSoonCount, longestLifetimeDays } =
    summarizeUsableTokenLifetimes(
      tokens,
      now,
      (token) => evaluateNanoHostTransportTokenUsability(token, now).usable
    );
  return { usableCount, longLivedCount, expiringSoonCount, longestLifetimeDays };
}

export {
  type AuthSecurityPostureSummary,
  disableCanonicalUserOffMain,
  ensureLocalUserOffMain,
  isCanonicalUserActiveOffMain,
  listUsableDeploymentAdminsOffMain,
  lookupCanonicalUserOffMain,
  type NanoHostTokenPostureSummary,
  readAuthSecurityPostureOffMain,
  readCoreAuthorityOffMain,
} from './identity-storage.js';
