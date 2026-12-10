import type { WorkspaceMember } from '@openkit/app-api-schemas';
import {
  isEntityId,
  type PortOutcome,
  type PortPage,
  type PortPageRequest,
  type PortResult,
} from '@openkit/protocol';
import type { CoreMode } from '../config/mode.js';
import type { WorkspaceMembershipRelation } from '../workspace-sharing.js';
import type { OpenKitAccessTokenScope } from './access-token.js';
import type {
  CreateOpenKitAccessTokenRecordInput,
  OpenKitAccessTokenIssueResult,
  OpenKitAccessTokenRecord,
} from './access-token-store.js';
import type { Actor, AuthSessionIdentity } from './identity.js';

/** Closed refusal codes emitted by the Identity (P04) port. */
export type IdentityRefusalCode =
  | 'unauthenticated'
  | 'credential_revoked'
  | 'credential_expired'
  | 'credential_rotated'
  | 'invalid_credential_scope'
  | 'invalid_expiration'
  | 'local_identity_unavailable'
  | 'token_not_found'
  | 'identity_store_unavailable';

/** Non-secret public token metadata projection (`issue-and-revoke-workspace-access.story.md`). */
export type IdentityTokenPublicSummary = Omit<OpenKitAccessTokenRecord, 'issuerRef'>;

/** Current Workspace membership snapshot resolved without inferring from filesystem layout. */
export interface IdentityMembershipSnapshot {
  readonly workspaceId: string;
  readonly userId: string;
  readonly member: WorkspaceMember | null;
  readonly activeRelation: WorkspaceMembershipRelation | null;
}

/** Injected implementation capabilities captured by `bindIdentityPort` without cyclic value imports. */
export interface IdentityPortBindings {
  readonly actorFromRequest: (request: Request, mode: CoreMode, localUserId: string) => Actor;
  readonly actorFromSession: (session: AuthSessionIdentity) => Actor;
  readonly ensureLocalUser: () => Promise<string>;
  readonly isExpiryStrictlyFuture: (expiresAt: string, now: Date) => boolean;
  readonly issueToken: (
    input: CreateOpenKitAccessTokenRecordInput
  ) => Promise<OpenKitAccessTokenIssueResult> | OpenKitAccessTokenIssueResult;
  readonly revokeToken: (
    tokenId: string,
    now?: Date
  ) => Promise<OpenKitAccessTokenRecord | null> | OpenKitAccessTokenRecord | null;
  readonly listTokens: () =>
    | Promise<readonly OpenKitAccessTokenRecord[]>
    | readonly OpenKitAccessTokenRecord[];
  readonly verifyBearerToken: (input: {
    readonly secret: string;
    readonly channel?: string;
    readonly now?: Date;
  }) =>
    | Promise<
        | { readonly ok: true; readonly actor: Actor; readonly record: OpenKitAccessTokenRecord }
        | { readonly ok: false; readonly reason: IdentityRefusalCode }
      >
    | { readonly ok: true; readonly actor: Actor; readonly record: OpenKitAccessTokenRecord }
    | { readonly ok: false; readonly reason: IdentityRefusalCode };
  readonly readMembership: (
    workspaceId: string,
    userId: string
  ) =>
    | Promise<{
        readonly member: WorkspaceMember | null;
        readonly activeRelation: WorkspaceMembershipRelation | null;
      }>
    | {
        readonly member: WorkspaceMember | null;
        readonly activeRelation: WorkspaceMembershipRelation | null;
      };
}

/**
 * P04 · Identity public port (`apps/nanocore/src/auth/identity.ts`).
 *
 * Establishes the current authenticated principal (`Actor`), manages one-time token issuance,
 * cascading revocation, and safe non-secret token inventory, and resolves Workspace membership
 * relationships without granting permission (`docs/core/identity.md`, `m3-minimal.md` P04).
 */
export interface IdentityPort {
  /** Resolves the implicit local actor for a local-mode request; refuses server mode or missing user. */
  authenticateLocalRequest(input: {
    readonly request: Request;
    readonly mode: CoreMode;
    readonly localUserId: string;
  }): PortResult<Actor, IdentityRefusalCode>;

  /** Converts a verified browser `AuthSession` into the canonical non-secret `Actor`. */
  authenticateSession(input: {
    readonly session: AuthSessionIdentity;
  }): PortResult<Actor, IdentityRefusalCode>;

  /** Verifies a presented bearer token online (including issuer chain); never echoes the secret. */
  verifyAccessToken(input: {
    readonly presentedSecret: string;
    readonly channel?: string;
    readonly now?: Date;
    readonly requestId: string;
  }): Promise<
    PortOutcome<
      { readonly actor: Actor; readonly token: IdentityTokenPublicSummary },
      IdentityRefusalCode
    >
  >;

  /** Ensures the unique canonical local `User` exists during fresh local initialization. */
  ensureLocalIdentity(input: {
    readonly requestId: string;
  }): Promise<PortOutcome<{ readonly userId: string }, IdentityRefusalCode>>;

  /** Issues one scoped access token and returns its plaintext secret exactly once. */
  issueAccessToken(input: {
    readonly ownerUserId: string;
    readonly scope: OpenKitAccessTokenScope;
    readonly workspaceIds: readonly string[];
    readonly expiresAt: string;
    readonly now?: Date;
    readonly requestId: string;
  }): Promise<PortOutcome<OpenKitAccessTokenIssueResult, IdentityRefusalCode>>;

  /** Revokes an access token and its rotation family immediately. */
  revokeAccessToken(input: {
    readonly tokenId: string;
    readonly now?: Date;
    readonly requestId: string;
  }): Promise<PortOutcome<IdentityTokenPublicSummary, IdentityRefusalCode>>;

  /** Lists safe non-secret token metadata, including `lastUsedChannel`, without secret material. */
  listAccessTokens(input: {
    readonly ownerUserId?: string;
    readonly page?: PortPageRequest;
    readonly requestId: string;
  }): Promise<PortOutcome<PortPage<IdentityTokenPublicSummary>, IdentityRefusalCode>>;

  /** Resolves current Workspace membership and owner relationship facts for Policy evaluation. */
  resolveMembership(input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly requestId: string;
  }): Promise<PortOutcome<IdentityMembershipSnapshot, IdentityRefusalCode>>;
}

function redactTokenRecord(record: OpenKitAccessTokenRecord): IdentityTokenPublicSummary {
  const { issuerRef: _issuerRef, ...publicSummary } = record;
  return publicSummary;
}

/** Binds P04 `IdentityPort` to NanoCore's existing authentication, token, and membership owners. */
export function bindIdentityPort(bindings: IdentityPortBindings): IdentityPort {
  return {
    authenticateLocalRequest(input) {
      try {
        return {
          ok: true,
          value: bindings.actorFromRequest(input.request, input.mode, input.localUserId),
        };
      } catch {
        return {
          ok: false,
          refusal: {
            code: 'local_identity_unavailable',
            message: 'Canonical local User authority is unavailable for this request.',
            owner: 'identity',
          },
        };
      }
    },
    authenticateSession(input) {
      try {
        return { ok: true, value: bindings.actorFromSession(input.session) };
      } catch {
        return {
          ok: false,
          refusal: {
            code: 'unauthenticated',
            message: 'Canonical session User authority is unavailable.',
            owner: 'identity',
          },
        };
      }
    },
    async verifyAccessToken(input) {
      try {
        const verified = await bindings.verifyBearerToken({
          secret: input.presentedSecret,
          ...(input.channel === undefined ? {} : { channel: input.channel }),
          ...(input.now === undefined ? {} : { now: input.now }),
        });
        if (!verified.ok) {
          return {
            status: 'refused-before-post',
            refusal: {
              code: verified.reason,
              message: 'Access token verification failed.',
              owner: 'identity',
              requestId: input.requestId,
            },
          };
        }
        return {
          status: 'committed',
          value: {
            actor: verified.actor,
            token: redactTokenRecord(verified.record),
          },
        };
      } catch {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'identity_store_unavailable',
            message: 'Access token authority could not be verified.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
    },
    async ensureLocalIdentity(input) {
      try {
        const userId = await bindings.ensureLocalUser();
        return { status: 'committed', value: { userId } };
      } catch (error) {
        if (
          error instanceof Error &&
          'commit' in error &&
          (error as { commit?: unknown }).commit === 'unknown'
        ) {
          return {
            status: 'unknown-after-post',
            readBackKey: {
              owner: 'identity',
              scope: { kind: 'server' },
              operation: 'identity.ensureLocalIdentity',
              requestId: input.requestId,
            },
            reason: 'Local identity initialization lost worker acknowledgement.',
          };
        }
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'local_identity_unavailable',
            message: 'Canonical local User initialization was refused.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
    },
    async issueAccessToken(input) {
      const now = input.now ?? new Date();
      if (!isEntityId('usr', input.ownerUserId)) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'unauthenticated',
            message: 'Invalid token owner User identity.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
      if (!bindings.isExpiryStrictlyFuture(input.expiresAt, now)) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'invalid_expiration',
            message: 'Token expiration must be strictly in the future.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
      if (
        (input.scope === 'workspace' || input.scope === 'workspace-readonly') &&
        input.workspaceIds.length === 0
      ) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'invalid_credential_scope',
            message: 'Workspace-scoped access tokens require at least one Workspace.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
      try {
        const issued = await bindings.issueToken({
          ownerUserId: input.ownerUserId,
          scope: input.scope,
          workspaceIds: input.workspaceIds,
          expiresAt: input.expiresAt,
          now,
        });
        return { status: 'committed', value: issued };
      } catch {
        return {
          status: 'unknown-after-post',
          readBackKey: {
            owner: 'identity',
            scope: { kind: 'server' },
            operation: 'identity.issueAccessToken',
            requestId: input.requestId,
          },
          reason: 'Token issuance failed or lost acknowledgement.',
        };
      }
    },
    async revokeAccessToken(input) {
      try {
        const revoked = await bindings.revokeToken(input.tokenId, input.now);
        if (!revoked) {
          return {
            status: 'refused-before-post',
            refusal: {
              code: 'token_not_found',
              message: 'Access token was not found.',
              owner: 'identity',
              requestId: input.requestId,
            },
          };
        }
        return { status: 'committed', value: redactTokenRecord(revoked) };
      } catch {
        return {
          status: 'unknown-after-post',
          readBackKey: {
            owner: 'identity',
            scope: { kind: 'server' },
            operation: 'identity.revokeAccessToken',
            requestId: input.requestId,
            correlationId: input.tokenId,
          },
          reason: 'Token revocation failed or lost acknowledgement.',
        };
      }
    },
    async listAccessTokens(input) {
      try {
        const records = await bindings.listTokens();
        const filtered = (
          input.ownerUserId === undefined
            ? records
            : records.filter((record) => record.ownerUserId === input.ownerUserId)
        ).map(redactTokenRecord);
        const startIndex = input.page?.cursor
          ? Math.max(0, filtered.findIndex((item) => item.tokenId === input.page?.cursor) + 1)
          : 0;
        const limit =
          input.page?.limit && input.page.limit > 0 ? input.page.limit : filtered.length;
        const items = filtered.slice(startIndex, startIndex + limit);
        const nextItem = filtered[startIndex + limit];
        return {
          status: 'committed',
          value: {
            items,
            nextCursor: nextItem ? nextItem.tokenId : null,
          },
        };
      } catch {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'identity_store_unavailable',
            message: 'Access token inventory is unavailable.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
    },
    async resolveMembership(input) {
      try {
        const snapshot = await bindings.readMembership(input.workspaceId, input.userId);
        return {
          status: 'committed',
          value: {
            workspaceId: input.workspaceId,
            userId: input.userId,
            member: snapshot.member,
            activeRelation: snapshot.activeRelation,
          },
        };
      } catch {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'identity_store_unavailable',
            message: 'Workspace membership authority is unavailable.',
            owner: 'identity',
            requestId: input.requestId,
          },
        };
      }
    },
  };
}
