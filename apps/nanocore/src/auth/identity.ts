import { allocateEntityId, isEntityId } from '@openkit/protocol';
import type { CoreMode } from '../config/mode.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { CoreDb } from '../storage/db.js';
import { ensureUserLayout } from '../storage/fs-layout.js';
import { users } from '../storage/schema/better-auth/index.js';
import type { OpenKitAccessTokenScope } from './access-token.js';
import { ensureLocalUserOffMain } from './identity-storage.js';
import type { ControlLocalIdentity } from './local-identity-codecs.js';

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

/** Applies the unique-local lookup and fresh-only allocation inside a Core transaction. */
export function applyControlLocalIdentity(coreDb: CoreDb, input: ControlLocalIdentity): string {
  if (coreDb.scope !== 'core' || !coreDb.sqlite.inTransaction) {
    throw new Error('Local identity ensure requires an open Core transaction.');
  }
  const existing = coreDb.sqlite.prepare("SELECT id FROM users WHERE kind = 'local'").all();
  if (existing.length > 0) return getLocalUserId(coreDb);
  const count = coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get() as {
    count: number;
  };
  if (!input.freshInitialization || count.count !== 0) {
    throw new Error('Missing local User on an initialized deployment requires inspection.');
  }
  const now = new Date();
  const id = allocateEntityId('usr');
  coreDb.db
    .insert(users)
    .values({
      id,
      kind: 'local',
      displayName: 'Local User',
      email: 'local@local.openkit.invalid',
      emailVerified: false,
      image: null,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now.toISOString(),
    })
    .run();
  return id;
}

/**
 * Joins canonical local initialization off-Main, then completes the existing User layout.
 * Reopen and disabled state reuse the recorded identity; an uncertain result cannot renew allocation authority.
 */
export async function ensureLocalUser(coreDb: CoreDb): Promise<string> {
  const freshInitialization = coreDb.canInitializeLocalUser;
  coreDb.canInitializeLocalUser = false;
  let id: string;
  try {
    id = await ensureLocalUserOffMain(coreDb.dataRoot, { freshInitialization });
  } catch (error) {
    if (
      freshInitialization &&
      error instanceof ControlStoreWorkerError &&
      error.commit === 'not-committed'
    ) {
      coreDb.canInitializeLocalUser = true;
    }
    throw error;
  }
  ensureUserLayout(coreDb.dataRoot, id);
  return id;
}

export * from './identity-port.js';
